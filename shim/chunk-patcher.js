// Biketerra JS chunk patcher (shared by Electron host and tested against live chunks).
// Improves ambient road visuals and junction integration using data Biketerra fetches:
//   1. Preserves per-road width & surfaceIndex & roadClass from road tiles.
//   2. Enforces compatible width/surface when merging segments and prefers collinear
//      through-roads at T-junctions.
//   3. Snaps ambient-to-ambient junction endpoints cleanly onto crossing centerlines
//      without overshooting, disables destructive chord-skipping splices, and suppresses
//      lollipop semicircle caps at junctions.
//   4. Grades coarse & fine ambient roadbeds flush (no -0.35m cliff), blends junction
//      heights smoothly into the main route, populates roadProximity/surfaceIndex/routeDist
//      so paved public ambient roads receive 2m concrete sidewalks, curbs, and verges, and
//      clears grass/trees/shrubs/water cleanly across roads and sidewalks.
//   5. Clips ambient roads cleanly up to the main route edge (with shallow Y-merge support
//      and mitered diagonal ends), and masks edge lines & center dashes by direct overlap
//      against both the main route and intersecting/parallel ambient roads.
//   6. Places alternating streetlights with night lampPositions along urban paved ambient
//      roads that have sidewalks.
//
// All rules match by stable code shape + capture minified identifiers dynamically so
// Biketerra redeploys (new hashes / renamed locals) either match cleanly or fail-safe
// with unmodified chunks and clear log telemetry.

'use strict';

// Default option for skipping Biketerra's main-route asphalt mesh (exposed in desktop Terra
// Settings, turned OFF by default). When enabled, OSM ambient roads render the entire asphalt
// network uniformly across intersections (bridges, tunnels, turnbacks, and non-asphalt surfaces
// still use the route mesh).
const DEFAULT_SKIP_ASPHALT_ROUTE_ROAD = false;

function applyRule(src, name, regex, replacer, applied, missed) {
  let hit = false;
  const out = typeof replacer === 'function'
    ? src.replace(regex, (...args) => {
        const res = replacer(...args);
        if (res !== args[0]) hit = true;
        return res;
      })
    : src.replace(regex, replacer);
  if (typeof replacer !== 'function') {
    hit = out !== src;
  }
  if (hit) {
    applied.push(name);
    return out;
  }
  missed.push(name);
  return src;
}

// Use the native half-width only where an OSM road follows the asphalt route.
function matchRouteWidths(polylines, lookupRoad) {
  function routeAt(x, z) {
    const road = lookupRoad(x, z);
    if (!road || road.w <= .5 || road.n.brunnel || road.n.isTurnback ||
        (road.n.surfaceIndex ?? 0) !== 0 || !Number.isFinite(road.n.halfWidth) ||
        road.n.halfWidth <= 0 || Math.hypot(x - road.p.x, z - road.p.z) >= 1.5) return null;
    // The corridor lookup reuses its result objects, including the projected position.
    const { na, nb, t } = road;
    const hw = Number.isFinite(na?.halfWidth) && Number.isFinite(nb?.halfWidth) && Number.isFinite(t)
      ? na.halfWidth + (nb.halfWidth - na.halfWidth) * t
      : road.n.halfWidth;
    return { x: road.p.x, z: road.p.z, hw };
  }

  return polylines.flatMap(polyline => {
    const points = polyline.points;
    if (polyline.subtype === 'rail' || polyline.surfaceIndex !== 0 || points.length < 2) return [polyline];
    const runs = [];
    let run;
    const matched = new Set();
    for (let i = 1; i < points.length; i++) {
      const from = points[i - 1], to = points[i];
      const dx = to.x - from.x, dz = to.z - from.z;
      const length = Math.hypot(dx, dz);
      if (length < .001) continue;
      const steps = Math.ceil(length / 8);
      const pointAt = fraction => ({ x: from.x + dx * fraction, z: from.z + dz * fraction });
      for (let step = 0; step < steps; step++) {
        const a = pointAt((step + .2) / steps), b = pointAt((step + .8) / steps);
        const first = routeAt(a.x, a.z), last = routeAt(b.x, b.z);
        let routeWidth;
        if (first && last) {
          const rx = last.x - first.x, rz = last.z - first.z;
          const projected = Math.hypot(rx, rz);
          if (projected >= .3 * length / steps &&
              Math.abs(rx * dx + rz * dz) >= .9 * projected * length) {
            routeWidth = routeAt((a.x + b.x) / 2, (a.z + b.z) / 2)?.hw;
          }
        }
        const hw = routeWidth ?? polyline.hw;
        if (!run || run.hw !== hw || matched.has(run) !== (routeWidth !== undefined)) {
          run = { ...polyline, hw, _btRouteAligned: routeWidth !== undefined, points: [step === 0 ? from : pointAt(step / steps)] };
          runs.push(run);
          if (routeWidth !== undefined) matched.add(run);
        }
        if (step === steps - 1) run.points.push(to);
        else run.points.push(pointAt((step + 1) / steps));
      }
    }
    // The ride may begin just beyond an OSM junction. Carry its width over the
    // short, straight end of the same approach, where there is no ride corridor.
    function extendWidth(tail, neighbor, atStart) {
      if (!tail || !neighbor || matched.has(tail) || !matched.has(neighbor)) return;
      const path = tail.points;
      const next = neighbor.points;
      const join = atStart ? next[0] : next.at(-1);
      const inner = atStart ? next[1] : next.at(-2);
      const dx = atStart ? inner.x - join.x : join.x - inner.x;
      const dz = atStart ? inner.z - join.z : join.z - inner.z;
      const tangentLength = Math.hypot(dx, dz);
      if (tangentLength < .001) return;
      let length = 0;
      for (let i = 1; i < path.length; i++) {
        const sx = path[i].x - path[i - 1].x, sz = path[i].z - path[i - 1].z;
        const segmentLength = Math.hypot(sx, sz);
        if (sx * dx + sz * dz < .95 * segmentLength * tangentLength) return;
        length += segmentLength;
      }
      if (length > 18) return;
      neighbor.points = atStart
        ? [...path.slice(0, -1), ...next]
        : [...next, ...path.slice(1)];
      runs.splice(atStart ? 0 : runs.length - 1, 1);
    }
    extendWidth(runs[0], runs[1], true);
    extendWidth(runs.at(-1), runs.at(-2), false);
    if (!matched.size) return [polyline];
    for (let i = 0; i < runs.length; i++) {
      if (i > 0) runs[i].jStart = true;
      if (i < runs.length - 1) runs[i].jEnd = true;
    }
    return runs;
  });
}

function patchTilePrepChunk(src, options = {}) {
  const skipAsphaltRouteRoad = Boolean(options && options.skipAsphaltRouteRoad);
  const applied = [];
  const missed = [];
  let out = src;

  // Capture shared helpers from original chunk before rewriting target functions.
  const mElev = out.match(/=([\w$]+)\.getElevation\([\w$]+,[\w$]+\)\?\?0/);
  const mSampleAttr = out.match(/sampleAttribute\(([\w$]+),([\w$]+),([\w$]+)\)\{let ([\w$]+)=this\.heightfield;return ([\w$]+)\(\1,\4\.res,\4\.cellSize,\4\.size\/2,\2,\3\)\}/);
  const mRamp = out.match(/function ([\w$]+)\(([\w$]+)\)\{return \2<0\?0:\2<3\?\2\/3:1\}/);
  const mRoute = out.match(/var ([\w$]+)=([\w$]+)\(\);function [\w$]+\([\w$]+,[\w$]+,[\w$]+\)\{let\{road:[\w$]+\}=([\w$]+)\([\w$]+,[\w$]+,\1\);/);
  const mClip = out.match(/\}function ([\w$]+)\(([\w$]+)\)\{if\(!([\w$]+)\(\)\.length\)return \2;/);

  // 1. Ut()/Wt(): keep real width (standard public roads >= defaultHw 3.2m so they match the
  //    main route's 6.4m width; service/living_street stay narrower), surfaceIndex, roadClass.
  out = applyRule(
    out,
    'prep.preserveWidthSurface',
    /let ([\w$]+)=\{points:([\w$]+)\.points,hw:([\w$]+),surfaceIndex:0,subtype:\2\.subtype\};/,
    'let $1={points:$2.points,hw:($2.subtype!==`rail`&&$2.roadClass!==`service`&&$2.roadClass!==`living_street`)?(Number.isFinite($2.width)?Math.max($3,Math.min(5.5,$2.width*.5)):$3):(Number.isFinite($2.width)?Math.max(1.8,Math.min(5.5,$2.width*.5)):$3),surfaceIndex:$2.surfaceIndex??0,subtype:$2.subtype,roadClass:$2.roadClass};',
    applied,
    missed
  );

  // 2a. Nt()/Pt(): at zero/near-zero distance junctions, prefer merging collinear through-roads.
  out = applyRule(
    out,
    'prep.collinearMerge',
    /let ([\w$]+)=([\w$]+)\[([\w$]+)\],([\w$]+)=\2\[([\w$]+)\];if\(\1\.polyIdx===\4\.polyIdx\)continue;([\s\S]{0,420}?)\n?\s*([\w$]+)\.push\(\{i:\3,j:\5,dist:([\w$]+)\}\)\}\7\.sort\(\(([\w$]+),([\w$]+)\)=>\9\.dist-\10\.dist\);/,
    (_, d1, arr, i1, d2, i2, mid, pairs, dist, a, b) =>
      `let ${d1}=${arr}[${i1}],${d2}=${arr}[${i2}];if(${d1}.polyIdx===${d2}.polyIdx)continue;${mid}` +
      `${pairs}.push({i:${i1},j:${i2},dist:${dist},align:-(${d1}.hx*${d2}.hx+${d1}.hz*${d2}.hz)})}` +
      `${pairs}.sort((${a},${b})=>(${a}.dist<1&&${b}.dist<1)?(${b}.align-${a}.align):(${a}.dist-${b}.dist));`,
    applied,
    missed
  );

  // 2b. Nt()/Pt(): only merge polylines of compatible width & surfaceIndex.
  out = applyRule(
    out,
    'prep.mergeCompat',
    /([\w$]+)\.subtype===[`'"]rail[`'"]==\(([\w$]+)\.subtype===[`'"]rail[`'"]\)&&\(/,
    '($1.subtype===`rail`==($2.subtype===`rail`)&&Math.abs($1.hw-$2.hw)<.6&&$1.surfaceIndex===$2.surfaceIndex)&&(',
    applied,
    missed
  );

  // 3a. It()/Lt(): replace blind +hw overshoot with exact snap/intersection + jStart/jEnd flags.
  out = applyRule(
    out,
    'prep.snapJunctions',
    /function ([\w$]+)\(([\w$]+)\)\{let ([\w$]+)=([\w$]+)\*3;for\(let [\w$]+=0;[\w$]+<\2\.length;[\w$]+\+\+\)\{[\s\S]*?\.unshift\([\w$]+\):[\w$]+\.push\([\w$]+\)\}\}\}\}(?=function [\w$]+\([\w$]+\)\{if\([\w$]+\.length<2\)return )/,
    (_, fnName, argName, _tmp, defaultHw) =>
      `function _btSnapHw(){return ${defaultHw}}` +
      `function ${fnName}(${argName}){` +
      `for(let n=0;n<${argName}.length;n++){` +
      `let p=${argName}[n],r=p.points;if(r.length<2)continue;` +
      `let hw=p.hw,isRail=p.subtype===\`rail\`;` +
      `for(let a=0;a<2;a++){` +
      `let idx=a===0?0:r.length-1,nxt=a===0?1:r.length-2,o=r[idx],s=r[nxt];` +
      `let dx=o.x-s.x,dz=o.z-s.z,u=Math.hypot(dx,dz);if(u<.001)continue;` +
      `dx/=u;dz/=u;` +
      `let bestD=1e9,bestQx=0,bestQz=0,bestKhw=hw,bestT=.5,bestRayU=1e9,bestRx=0,bestRz=0;` +
      `for(let k=0;k<${argName}.length;k++){` +
      `if(k===n)continue;let q=${argName}[k];if((q.subtype===\`rail\`)!==isRail)continue;` +
      `let qp=q.points;if(qp.length<2)continue;` +
      `let snapR=Math.max(_btSnapHw()*3,hw+q.hw+3);` +
      `for(let m=0;m<qp.length-1;m++){` +
      `let ax=qp[m].x,az=qp[m].z,bx=qp[m+1].x,bz=qp[m+1].z;` +
      `if(Math.max(ax,bx)<o.x-snapR||Math.min(ax,bx)>o.x+snapR||Math.max(az,bz)<o.z-snapR||Math.min(az,bz)>o.z+snapR)continue;` +
      `let sx=bx-ax,sz=bz-az,l2=sx*sx+sz*sz;` +
      `let t=l2>1e-6?Math.max(0,Math.min(1,((o.x-ax)*sx+(o.z-az)*sz)/l2)):0;` +
      `let cx=ax+sx*t,cz=az+sz*t,d=Math.hypot(o.x-cx,o.z-cz);` +
      `if(d<bestD&&d<snapR){bestD=d;bestQx=cx;bestQz=cz;bestKhw=q.hw;bestT=(m===0&&t<.02)||(m===qp.length-2&&t>.98)?0:.5}` +
      `let denom=dx*sz-dz*sx;` +
      `if(Math.abs(denom)>1e-4){` +
      `let rx=ax-o.x,rz=az-o.z,ur=(rx*sz-rz*sx)/denom,vs=(rx*dz-rz*dx)/denom;` +
      `if(ur>0&&ur<snapR&&vs>=-.02&&vs<=1.02&&ur<bestRayU){bestRayU=ur;bestRx=o.x+dx*ur;bestRz=o.z+dz*ur;bestKhw=Math.max(bestKhw,q.hw)}` +
      `}}}` +
      `let limit=Math.max(_btSnapHw()*3,hw+bestKhw+3);` +
      `if(bestD<=.35){` +
      `if(bestD>.02)r[idx]={x:bestQx,z:bestQz};` +
      `else if(bestT===0&&hw<=bestKhw+.5){let nud=Math.min(.35*Math.min(hw,bestKhw),.5);r[idx]={x:o.x+dx*nud,z:o.z+dz*nud}}` +
      `if(a===0)p.jStart=!0;else p.jEnd=!0` +
      `}else if(bestRayU<limit){` +
      `let pt={x:bestRx,z:bestRz};bestRayU>.5?(a===0?r.unshift(pt):r.push(pt)):(r[idx]=pt);` +
      `if(a===0)p.jStart=!0;else p.jEnd=!0` +
      `}else if(bestD<=hw+bestKhw+2.5){` +
      `let pt={x:bestQx,z:bestQz};bestD>.5?(a===0?r.unshift(pt):r.push(pt)):(r[idx]=pt);` +
      `if(a===0)p.jStart=!0;else p.jEnd=!0` +
      `}}}}`,
    applied,
    missed
  );

  // 3b. Ut()/Wt(): skip destructive vertex-skipping chord splice.
  out = applyRule(
    out,
    'prep.skipChordSplice',
    /([\w$]+\.ambientRoadPolylines)=([\w$]+)\(\1\),([\w$]+)\(\1\),(\1=[\w$]+\(\1\),)?/,
    '$1=$2($1),$3($1),',
    applied,
    missed
  );

  // 4. Vt()/Ht(): clip to main route edge (r.e < -0.35), solve exact per-edge shifts against
  //    the true curved/straight route boundary (-0.55m, reaching tangent merges up to 24m),
  //    catch shallow Y-merges (dot < -0.12 or cDist < 0.5), and drop parallel ghost slivers.
  out = applyRule(
    out,
    'prep.clipToRoute',
    /var ([\w$]+)=([\w$]+)\(\);function ([\w$]+)\(([\w$]+),([\w$]+),([\w$]+)\)\{let\{road:([\w$]+)\}=([\w$]+)\(\4,\5,\1\);return \7&&\7\.d<\6\?\7\.d:1\/0\}function ([\w$]+)\([\s\S]*?\}function ([\w$]+)\(([\w$]+)\)\{if\(!([\w$]+)\(\)\.length\)return \11;[\s\S]*?return [\w$]+\}(?=function [\w$]+\([\w$]+,[\w$]+=0\)\{return\([\w$]+\?\?\[\]\)\.flatMap)/,
    (_, rtVar, otFn, ztFn, _zx, _zz, _zn, _zr, lookupFn, _btFn, vtFn, vtArg, segsFn) =>
      `var ${rtVar}=${otFn}();` +
      (skipAsphaltRouteRoad
        ? `function ${ztFn}(x,z,m){let{road:r}=${lookupFn}(x,z,${rtVar});return r&&r.w>.5&&(r.n.brunnel||r.n.isTurnback||(r.n.surfaceIndex??0)!==0)&&r.e<m?r.e:1/0}`
        : `function ${ztFn}(x,z,m){let{road:r}=${lookupFn}(x,z,${rtVar});return r&&r.w>.5&&r.e<m?r.e:1/0}`) +
      `function _btPrepSegs(){return ${segsFn}()}function _btPrepLook(x,z){return ${lookupFn}(x,z,${rtVar})}function _btPrepZt(x,z,m){return ${ztFn}(x,z,m)}` +
      `function _btHit(a,b,m,th){let ix=a.x,iz=a.z,ox=b.x,oz=b.z,c=a.dist<th;for(let k=0;k<6;k++){let mx=(ix+ox)*.5,mz=(iz+oz)*.5;_btPrepZt(mx,mz,m)<th===c?(ix=mx,iz=mz):(ox=mx,oz=mz)}return{x:(ix+ox)*.5,z:(iz+oz)*.5}}` +
      `function _btRouteInfo(pt,nxt,hw,isStart){` +
      `let{road:r}=_btPrepLook(pt.x,pt.z);if(!r||r.w<=.5)return null;` +
      `let dx=isStart?(nxt.x-pt.x):(pt.x-nxt.x),dz=isStart?(nxt.z-pt.z):(pt.z-nxt.z),seg=Math.hypot(dx,dz);` +
      `if(seg<.001)return{py:r.p.y,tL:0,tR:0};dx/=seg;dz/=seg;` +
      `let nx=-dz,nz=dx,dir=isStart?-1:1,tgt=-Math.min(.55,r.n.halfWidth*.45),deep=-Math.min(1.4,r.n.halfWidth*.75),maxP=Math.min(hw*6,24),maxB=Math.min(seg*.85,hw*3);` +
      `let solve=(sx,sz)=>{` +
      `let ex=pt.x+sx*hw,ez=pt.z+sz*hw;` +
      `let probe=(s)=>{let{road:q}=_btPrepLook(ex+dx*(s*dir),ez+dz*(s*dir));return q&&q.w>.5?q.e:1/0};` +
      `let e0=probe(0);if(!Number.isFinite(e0))return 0;` +
      `if(e0>tgt){let prevS=0,bestS=0,bestE=e0;for(let s=.5;s<=maxP;s+=.5){let e=probe(s);if(e<bestE){bestE=e;bestS=s}if(e<=tgt){let a=prevS,b=s;for(let k=0;k<6;k++){let md=(a+b)*.5;probe(md)<=tgt?(b=md):(a=md)}return b*dir}if(s>1&&e>bestE+.4)break;prevS=s}return bestE<0?bestS*dir:0}` +
      `if(e0<deep){let prevS=0;for(let s=.5;s<=maxB;s+=.5){let e=probe(-s);if(e>=tgt){let a=-s,b=prevS;for(let k=0;k<6;k++){let md=(a+b)*.5;probe(md)>=tgt?(a=md):(b=md)}return b*dir}prevS=-s}return -maxB*dir}` +
      `return 0};` +
      `return{py:r.p.y,tL:solve(nx,nz),tR:solve(-nx,-nz)}}` +
      `function ${vtFn}(${vtArg}){let _t;if(!_btPrepSegs().length){_t=${vtArg}.map(_n=>({..._n}))}else{_t=[];let _m=20,_th=-.35;` +
      `for(let _n of ${vtArg}){let _pts=_n.points;if(_pts.length<2)continue;` +
      `let _o=Array(_pts.length);for(let _k=0;_k<_pts.length;_k++)_o[_k]=_btPrepZt(_pts[_k].x,_pts[_k].z,_m);` +
      `let _mc=Math.max(3.5,_n.hw+1.2),_cur=[],_cd=[],_hcs=!1;` +
      `let _flush=(_ce)=>{` +
      `if(_cur.length>=2){` +
      `let _me=-1e9;for(let _d of _cd)if(_d>_me)_me=_d;` +
      `if(_me>=_mc){` +
      `if(!_hcs&&!_n.jStart&&_cd[0]<3.5&&_cur.length>=2){let _dx=_cur[0].x-_cur[1].x,_dz=_cur[0].z-_cur[1].z,_dl=Math.hypot(_dx,_dz);if(_dl>.001){let{road:_inf}=_btPrepLook(_cur[0].x,_cur[0].z);if(_inf&&_inf.w>.5){let _mx=_cur[0].x-_inf.p.x,_mz=_cur[0].z-_inf.p.z,_ml=Math.hypot(_mx,_mz);if(_ml>.001&&(_cd[0]<.5||((_dx/_dl)*(_mx/_ml)+(_dz/_dl)*(_mz/_ml))<-.12)){let _st=Math.max(0,_cd[0])+.35;_cur.unshift({x:_cur[0].x+(_dx/_dl)*_st,z:_cur[0].z+(_dz/_dl)*_st});_hcs=!0}}}}` +
      `if(!_ce&&!_n.jEnd&&_cd[_cd.length-1]<3.5&&_cur.length>=2){let _L=_cur.length,_dx=_cur[_L-1].x-_cur[_L-2].x,_dz=_cur[_L-1].z-_cur[_L-2].z,_dl=Math.hypot(_dx,_dz);if(_dl>.001){let{road:_inf}=_btPrepLook(_cur[_L-1].x,_cur[_L-1].z);if(_inf&&_inf.w>.5){let _mx=_cur[_L-1].x-_inf.p.x,_mz=_cur[_L-1].z-_inf.p.z,_ml=Math.hypot(_mx,_mz);if(_ml>.001&&(_cd[_L-1]<.5||((_dx/_dl)*(_mx/_ml)+(_dz/_dl)*(_mz/_ml))<-.12)){let _st=Math.max(0,_cd[_L-1])+.35;_cur.push({x:_cur[_L-1].x+(_dx/_dl)*_st,z:_cur[_L-1].z+(_dz/_dl)*_st});_ce=!0}}}}` +
      `let _rs=_hcs?_btRouteInfo(_cur[0],_cur[1],_n.hw,!0):null,_re=_ce?_btRouteInfo(_cur[_cur.length-1],_cur[_cur.length-2],_n.hw,!1):null;` +
      `_t.push({..._n,points:_cur,jStart:Boolean(_rs||(_hcs?0:_n.jStart)),jEnd:Boolean(_re||(_ce?0:_n.jEnd)),routeStart:_rs,routeEnd:_re})` +
      `}}_cur=[];_cd=[];_hcs=!1};` +
      `for(let _k=0;_k<_pts.length;_k++){` +
      `if(_o[_k]<_th){if(_cur.length>0&&_k>0&&_o[_k-1]>=_th){let _h=_btHit({..._pts[_k-1],dist:_o[_k-1]},_pts[_k],_m,_th);_cur.push(_h);_cd.push(_th)}_flush(_k>0&&_o[_k-1]>=_th)}` +
      `else{if(_cur.length===0&&_k>0&&_o[_k-1]<_th){let _h=_btHit({..._pts[_k],dist:_o[_k]},_pts[_k-1],_m,_th);_cur.push(_h);_cd.push(_th);_hcs=!0}_cur.push(_pts[_k]);_cd.push(_o[_k])}` +
      `}_flush(!1)}}return _t}`,
    applied,
    missed
  );

  // 5. Wt()/Ut(): remove the -0.35m dip; build e._btAmbQuery from route-clipped polylines
  //    (matching what tl() actually draws!), suppress phantom semicircle caps behind
  //    junction endpoints, blend elevation smoothly to main route, grade coarse roadbed &
  //    2.5m shoulders, clear grass/trees across sidewalks, and update roadProximity/surfaceIndex.
  if (mElev && mSampleAttr && mRamp && mRoute && mClip) {
    const elevSvc = mElev[1];
    const sampleAttrFn = mSampleAttr[5];
    const jtFn = mRamp[1];
    const rtVar = mRoute[1];
    const lookupFn = mRoute[3];
    const clipFn = mClip[1];

    out = applyRule(
      out,
      'prep.ambientGrading',
      /async function ([\w$]+)\(([\w$]+),\{worldX:([\w$]+),worldZ:([\w$]+),roads:([\w$]+),task:([\w$]+)\}\)\{let [\w$]+=\2\.heightfield,[\s\S]*?\2\.ambientRoadPolylines=([\w$]+)\(\2\.ambientRoadPolylines\),([\w$]+)\(\2\.ambientRoadPolylines\),[\s\S]*?\(\w+&3\)==3&&await \6\.yield\(\)\}\}/,
      (orig, fnName, eVar, tVar, nVar, rVar, iVar, ptFn, itFn) => {
        const mHw = orig.match(/Math\.max\(([\w$]+),Math\.min\(5\.5,/);
        const defHw = mHw ? mHw[1] : 'O';
        return (
          `function _btPrepPt(p){return ${ptFn}(p)}function _btPrepIt(p){return ${itFn}(p)}function _btPrepClip(p){return ${clipFn}(p)}` +
          `function _btPrepSamp(a,b,c,d,e,f){return ${sampleAttrFn}(a,b,c,d,e,f)}function _btPrepElev(x,z){return ${elevSvc}.getElevation(x,z)}` +
          `function _btPrepRt(x,z){return ${lookupFn}(x,z,${rtVar}).road}function _btPrepRamp(d){return ${jtFn}(d)}function _btPrepHw(){return ${defHw}}` +
          `async function ${fnName}(${eVar},{worldX:${tVar},worldZ:${nVar},roads:${rVar},task:${iVar}}){` +
          `let a=${eVar}.heightfield,o=a.res,s=a.size/2,c=a.cellSize,l=o+1,_dh=_btPrepHw();` +
          `${eVar}._btWX=${tVar};${eVar}._btWZ=${nVar};${eVar}.ambientRoadPolylines=[];` +
          `for(let q of ${rVar}??[]){` +
          `let pl={points:q.points,hw:(q.subtype!==\`rail\`&&q.roadClass!==\`service\`&&q.roadClass!==\`living_street\`)?(Number.isFinite(q.width)?Math.max(_dh,Math.min(5.5,q.width*.5)):_dh):(Number.isFinite(q.width)?Math.max(1.8,Math.min(5.5,q.width*.5)):_dh),surfaceIndex:q.surfaceIndex??0,subtype:q.subtype,roadClass:q.roadClass};` +
          `${eVar}.ambientRoadPolylines.push(pl)` +
          `}` +
          `${eVar}.ambientRoadPolylines=_btPrepPt(${eVar}.ambientRoadPolylines);` +
          `_btPrepIt(${eVar}.ambientRoadPolylines);` +
          (skipAsphaltRouteRoad
            ? `${eVar}.ambientRoadPolylines=(${matchRouteWidths.toString()})(${eVar}.ambientRoadPolylines,_btPrepRt);`
            : '') +
          `let _clipped=_btPrepClip(${eVar}.ambientRoadPolylines);` +
          `let _exp=${eVar}.expandedHeights,_expH=s+2*c,_pad=s+24;` +
          `let _rawY=(wx,wz)=>{` +
          `let lx=wx-${tVar},lz=wz-${nVar};` +
          `if(_exp&&Math.abs(lx)<=_expH&&Math.abs(lz)<=_expH)return _btPrepSamp(_exp,o+4,c,_expH,lx,lz);` +
          `let ev=_btPrepElev(wx,wz);if(ev!=null)return ev;` +
          `return _exp?_btPrepSamp(_exp,o+4,c,_expH,Math.max(-_expH,Math.min(_expH,lx)),Math.max(-_expH,Math.min(_expH,lz))):0` +
          `};` +
          `let _roadY=(wx,wz)=>{` +
          `let ry=_rawY(wx,wz),mr=_btPrepRt(wx,wz);` +
          `if(mr&&mr.w>.5&&!mr.n.brunnel&&Math.abs(mr.p.y-ry)<10&&mr.e<14){let w=1-Math.max(0,mr.e-1.5)/12.5,sm=w*w*(3-2*w);ry=ry*(1-sm)+mr.p.y*sm}` +
          `return ry` +
          `};` +
          `let _segs=[],_grid=new Map(),_cs=16;` +
          `for(let pl of _clipped){` +
          `let pts=pl.points;if(!pts||pts.length<2)continue;` +
          `let pub=pl.subtype!==\`rail\`&&pl.roadClass!==\`service\`,si=pl.surfaceIndex??0,pav=si===0||si===1||si===2||si===6,cumD=0;` +
          `let _noS=Boolean(pl.jStart||pl.routeStart),_noE=Boolean(pl.jEnd||pl.routeEnd);` +
          `for(let k=0;k<pts.length-1;k++){` +
          `let p0=pts[k],p1=pts[k+1],dx=p1.x-p0.x,dz=p1.z-p0.z,sl=Math.hypot(dx,dz);` +
          `if(sl<.001){continue}` +
          `let minX=Math.min(p0.x,p1.x),maxX=Math.max(p0.x,p1.x),minZ=Math.min(p0.z,p1.z),maxZ=Math.max(p0.z,p1.z);` +
          `if(maxX<${tVar}-_pad||minX>${tVar}+_pad||maxZ<${nVar}-_pad||minZ>${nVar}+_pad){cumD+=sl;continue}` +
          `let steps=Math.max(1,Math.ceil(sl/6)),prevX=p0.x,prevZ=p0.z,prevD=cumD;` +
          `for(let st=1;st<=steps;st++){` +
          `let f=st/steps,nx=p0.x+dx*f,nz=p0.z+dz*f,nd=cumD+sl*f;` +
          `let sdx=nx-prevX,sdz=nz-prevZ,l2=sdx*sdx+sdz*sdz;` +
          `if(l2>1e-8){` +
          `let idx=_segs.length;` +
          `_segs.push({ax:prevX,az:prevZ,sdx,sdz,l2,ad:prevD,bd:nd,hw:pl.hw,si,pub,pav,capS:k===0&&st===1&&_noS,capE:k===pts.length-2&&st===steps&&_noE});` +
          `let mg=pl.hw+10,gx0=Math.floor((Math.min(prevX,nx)-mg)/_cs),gx1=Math.floor((Math.max(prevX,nx)+mg)/_cs),gz0=Math.floor((Math.min(prevZ,nz)-mg)/_cs),gz1=Math.floor((Math.max(prevZ,nz)+mg)/_cs);` +
          `for(let gz=gz0;gz<=gz1;gz++)for(let gx=gx0;gx<=gx1;gx++){let key=(gx+4096)*8192+(gz+4096),b=_grid.get(key);if(!b){b=[];_grid.set(key,b)}b.push(idx)}` +
          `}` +
          `prevX=nx;prevZ=nz;prevD=nd` +
          `}cumD+=sl` +
          `}}` +
          `if(!_segs.length){${eVar}._btAmbQuery=null;return}` +
          `${eVar}._btAmbQuery=(wx,wz)=>{` +
          `let b=_grid.get((Math.floor(wx/_cs)+4096)*8192+(Math.floor(wz/_cs)+4096));if(!b)return null;` +
          `let best=null,bestEdge=8.5,bestDist=0,bestU=0,bestCx=0,bestCz=0;` +
          `let bPub=null,bPubEdge=8.5,bPubU=0,bPubCx=0,bPubCz=0;` +
          `for(let idx of b){` +
          `let sg=_segs[idx],rawU=((wx-sg.ax)*sg.sdx+(wz-sg.az)*sg.sdz)/sg.l2,u=Math.max(0,Math.min(1,rawU));` +
          `let cx=sg.ax+sg.sdx*u,cz=sg.az+sg.sdz*u,d=Math.hypot(wx-cx,wz-cz),ed=d-sg.hw;` +
          `if((sg.capS&&rawU<0)||(sg.capE&&rawU>1))ed=Math.max(.05,ed);` +
          `if(ed<bestEdge){bestEdge=ed;bestDist=d;bestU=u;bestCx=cx;bestCz=cz;best=sg}` +
          `if(sg.pub&&ed<bPubEdge){bPubEdge=ed;bPubU=u;bPubCx=cx;bPubCz=cz;bPub=sg}` +
          `}if(!best)return null;` +
          `return{edge:bestEdge,dist:bestDist,hw:best.hw,y:_roadY(bestCx,bestCz),isPublic:best.pub,isPaved:best.pav,pubEdge:bPub?bPubEdge:void 0,pubSurf:bPub?bPub.si:0,pubAlongDist:bPub?bPub.ad+(bPub.bd-bPub.ad)*bPubU:0,pubCx:bPubCx,pubCz:bPubCz}` +
          `};` +
          `for(let r=0;r<=o;r++){` +
          `for(let k=0;k<=o;k++){` +
          `let wx=${tVar}-s+k*c,wz=${nVar}-s+r*c,p=r*l+k,q=${eVar}._btAmbQuery(wx,wz);if(!q)continue;` +
          (skipAsphaltRouteRoad
            ? `let _mr=_btPrepRt(wx,wz),_skipRt=Boolean(_mr&&_mr.w>.5&&!_mr.n.brunnel&&!_mr.n.isTurnback&&(_mr.n.surfaceIndex??0)===0);`
            : `let _skipRt=!1;`) +
          `let oldProx=${eVar}.roadProximity[p],tRoute=_skipRt?1:_btPrepRamp(oldProx);` +
          `if((${eVar}.waterWeight[p]<=.2||q.edge<0)&&q.edge<8){` +
          `let sh=(q.isPublic&&q.isPaved)?2.5:1,uH=q.edge<=sh?0:(q.edge-sh)/(8-sh);` +
          `let wH=(uH<=0?1:uH>=1?0:1-uH*uH*(3-2*uH))*tRoute;` +
          `a.data[p]=a.data[p]*(1-wH)+q.y*wH` +
          `}` +
          `let wA=0;` +
          `if(q.isPublic&&q.isPaved){wA=q.edge<=.3?1:q.edge<2.2?1-.5*((q.edge-.3)/1.9):q.edge<5.5?.5*(1-(q.edge-2.2)/3.3):0}` +
          `else{wA=q.edge<=.2?1:q.edge<4?1-(q.edge-.2)/3.8:0}` +
          `if((oldProx>=0||_skipRt)&&wA>${eVar}.ambientRoadWeight[p])${eVar}.ambientRoadWeight[p]=wA;` +
          `if(q.dist<q.hw+4)${eVar}.treeDensity[p]=0;` +
          `if(q.pubEdge!==void 0&&q.pubEdge<oldProx){${eVar}.roadProximity[p]=q.pubEdge;${eVar}.surfaceIndex[p]=q.pubSurf}` +
          `}(r&3)==3&&await ${iVar}.yield()}}`
        );
      },
      applied,
      missed
    );
  } else {
    missed.push('prep.ambientGrading');
  }

  // Forward _btAmbQuery & waterWeight on terrain context so Po(), zo(), co(), and edge stitcher
  // apply identical ambient grading and border normals across every tile boundary.
  out = applyRule(
    out,
    'prep.contextAmbQuery',
    /(function [\w$]+\(([\w$]+),\{worldX:[\w$]+,worldZ:[\w$]+\}\)\{[\s\S]*?rawOutside:\([\w$]+,[\w$]+\)=>[\w$]+\([^)]+\))(\})/,
    '$1,_btAmbQuery:$2._btAmbQuery,_btWater:$2.waterWeight$3',
    applied,
    missed
  );

  return { code: out, applied, missed };
}

function patchMeshBuilderChunk(src, options = {}) {
  const skipAsphaltRouteRoad = Boolean(options && options.skipAsphaltRouteRoad);
  const applied = [];
  const missed = [];
  let out = src;

  // Capture shared module-level symbols before rewriting functions.
  const mCor = out.match(/function [\w$]+\([\w$]+,[\w$]+,[\w$]+\)\{let [\w$]+=[\w$]+-3;return ([\w$]+)\([\w$]+,[\w$]+,([\w$]+)\)\.passes\.some/);
  const mKn = out.match(/let ([\w$]+)=([\w$]+)\[[\w$]+\],([\w$]+)=([\w$]+)\(\1\);if\(\3<1&&\(/);
  const mUc = out.match(/function [\w$]+\(\{segments:[\w$]+,gradients:[\w$]+,ox:[\w$]+,oz:[\w$]+,land:[\w$]+\}\)\{let [\w$]+=\{gradients:[\w$]+,land:[\w$]+\},([\w$]+)=new ([\w$]+)\(\{ox:[\w$]+,oz:[\w$]+\}\),[\w$]+=\[\];for\([\s\S]*?&&([\w$]+)\.has\([\w$]+\.surfaceIndex\?\?0\)\)for\([\s\S]*?\.\.\.([\w$]+)\(\1,[\w$]+\)\)\}/);
  const mOc = out.match(/var [\w$]+=32,[\w$]+=25,([\w$]+)=\.5,/);
  const mOoFine = out.match(/=await [\w$]+\(\{fineHeights:([\w$]+),levels:/);
  const mLo = out.match(/function [\w$]+\(([\w$]+),[\w$]+,[\w$]+,[\w$]+,[\w$]+\)\{let\{carved:[\w$]+,render:[\w$]+,res:[\w$]+,cellSize:[\w$]+,halfSize:[\w$]+\}=\1;if\(([\w$]+)\(/);

  // 1. Vo.getRoadsForTile: preserve roadClass on extracted segments.
  out = applyRule(
    out,
    'mesh.keepRoadClass',
    /let ([\w$]+)=([\w$]+)\?\.roadClass;if\(\1===[`'"]track[`'"]\|\|\1===[`'"]path[`'"]\)continue;let ([\w$]+)=\2\?\.width\?\?5,([\w$]+)=\2\?\.surfaceIndex\?\?0;for\(let ([\w$]+) of ([\w$]+)\(([\w$]+)\)\)\{let \7=([\w$]+)\(\5,([\w$]+),\3\+20\);\7&&([\w$]+)\.push\(\{width:\3,surfaceIndex:\4,subtype:([\w$]+),points:\7\}\)\}/,
    'let $1=$2?.roadClass;if($1===`track`||$1===`path`)continue;let $3=$2?.width??5,$4=$2?.surfaceIndex??0;for(let $5 of $6($7)){let $7=$8($5,$9,$3+20);$7&&$10.push({width:$3,surfaceIndex:$4,subtype:$11,roadClass:$1,points:$7})}',
    applied,
    missed
  );

  // 2. vo() + Mo() + oo() + co(): fine-scale ambient road/sidewalk grading, concrete
  //    sidewalks/curbs & verges on public ambient roads, grass/tree suppression, and
  //    symmetric tile-border height/attribute/normal evaluation (Po/zo/Bo/co).
  if (mOoFine && mKn && mLo) {
    const fineVar = mOoFine[1];
    const knFn = mKn[4];
    const sampleAttrFn = mLo[2];
    const corLookup = mCor ? mCor[1] : null;
    const corVar = mCor ? mCor[2] : null;
    let fineOk = true;

    const r1 = applyRule(
      out,
      'mesh.passFineHeightsToMo',
      /await ([\w$]+)\(\{tileData:([\w$]+),levels:([\w$]+),drawn:([\w$]+),context:([\w$]+),attrs:([\w$]+),roadUrban:([\w$]+),task:([\w$]+)\}\)/,
      `await $1({tileData:$2,fineHeights:${fineVar},levels:$3,drawn:$4,context:$5,attrs:$6,roadUrban:$7,task:$8})`,
      [],
      []
    );
    if (r1 === out) fineOk = false;
    out = r1;

    const r2 = applyRule(
      out,
      'mesh.moAmbientSidewalks',
      /async function ([\w$]+)\(\{tileData:([\w$]+),levels:([\w$]+),drawn:([\w$]+),context:([\w$]+),attrs:([\w$]+),roadUrban:([\w$]+),task:([\w$]+)\}\)\{let\{res:([\w$]+),stride:([\w$]+),cellSize:([\w$]+),halfSize:([\w$]+),sub:([\w$]+),fineStride:([\w$]+),fineCellSize:([\w$]+),worldX:([\w$]+),worldZ:([\w$]+)\}=\5,\{roadProximity:([\w$]+),surfaceIndex:([\w$]+),urban:([\w$]+),water:([\w$]+),ambientRoad:([\w$]+)\}=\6,([\w$]+)=([\w$]+)\(\2\.riverBankGrid,\15\),([\w$]+)=([\w$]+)\(([\w$]+)\(\2\.ambientRoadPolylines,([\w$]+)\)\),([\w$]+)=\{[\s\S]*?\},([\w$]+)=\[[\s\S]*?\],([\w$]+)=\[[\s\S]*?\],([\w$]+)=\[[\s\S]*?\],([\w$]+)=\[[\s\S]*?\],([\w$]+)=-1;for\(let ([\w$]+) of \4\)\{[\s\S]*?\}\}(?=function [\w$]+\(\{fineHeights:)/,
      (_, moFn, td, lv, drw, ctx, attrs, rUrb, tsk, res, st, cs, hs, sub, fSt, fCs, wx, wz, rp, si, urb, wat, ambR, rvB, vFn, ambG, eFn, nnFn, hoC, hitObj, srcArr, dstArr, shSrc, shDst, rowVar, vIdx) =>
        (skipAsphaltRouteRoad && corLookup ? `function _btCorMo(x,z){return ${corLookup}(x,z,${corVar})}` : '') +
        `async function ${moFn}({tileData:${td},fineHeights:_fh,levels:${lv},drawn:${drw},context:${ctx},attrs:${attrs},roadUrban:${rUrb},task:${tsk}}){` +
        `let{res:${res},stride:${st},cellSize:${cs},halfSize:${hs},sub:${sub},fineStride:${fSt},fineCellSize:${fCs},worldX:${wx},worldZ:${wz}}=${ctx},` +
        `{roadProximity:${rp},surfaceIndex:${si},urban:${urb},water:${wat},ambientRoad:${ambR},routeDist:_rd}=${attrs},` +
        `${rvB}=${vFn}(${td}.riverBankGrid,${fCs}),${ambG}=${eFn}(${nnFn}(${td}.ambientRoadPolylines,${hoC})),` +
        `${hitObj}={dist:1/0,hw:0,dx:0,dz:0,surfaceIndex:0,depth:0,shoreMargin:0},` +
        `${srcArr}=[${td}.treeDensityRaw,${td}.cropland,${td}.urban,${td}.waterWeight,${td}.waterFlowX,${td}.waterFlowZ,${td}.ambientRoadWeight],` +
        `${dstArr}=[${attrs}.treeDensity,${attrs}.cropland,${urb},${wat},${attrs}.waterFlowX,${attrs}.waterFlowZ,${ambR}],` +
        `${shSrc}=[${td}.shoreDistance,${td}.shoreSea],${shDst}=[new Float32Array(1),new Float32Array(1)],${rowVar}=-1;` +
        `let _aqFn=${td}._btAmbQuery;if(${ctx}&&!${ctx}._btAmbQuery)${ctx}._btAmbQuery=_aqFn;if(${ctx}&&!${ctx}._btWater)${ctx}._btWater=${td}.waterWeight;` +
        (() => {
          const bStart = _.indexOf(`for(let ${vIdx} of ${drw}){`);
          const bTxt = _.slice(bStart);
          const mBatch = bTxt.match(/([\w$]+)\(\w+,\w+,\w+,/);
          const mRiver = bTxt.match(/([\w$]+)\([\w$]+,[\w$]+,[\w$]+\.grid,[\w$]+\.near,!0\)<1\/0&&([\w$]+)\(/);
          const mStream = bTxt.match(/([\w$]+)\([\w$]+\.stream,[\w$]+,/);
          const batchFn = mBatch ? mBatch[1] : 't';
          const qSegFn = mRiver ? mRiver[1] : 's';
          const joFn = mRiver ? mRiver[2] : 'jo';
          const strmFn = mStream ? mStream[1] : 'd';
          return (
            `for(let ${vIdx} of ${drw}){` +
            `let _ci=${vIdx}%${fSt},_ri=(${vIdx}-_ci)/${fSt};_ri!==${rowVar}&&_ri%${sub}===0&&await ${tsk}.yield();${rowVar}=_ri;` +
            `let _v=${lv}[${vIdx}]>0,_lx=_ci*${fCs}-${hs},_lz=_ri*${fCs}-${hs};` +
            `${batchFn}(${srcArr},${dstArr},${vIdx},${res},${cs},${hs},_lx,_lz);` +
            `${rUrb}[${vIdx}]>=0&&(${urb}[${vIdx}]=${rUrb}[${vIdx}]);` +
            `let _wx=${wx}+_lx,_wz=${wz}+_lz;` +
            `if(_v&&${qSegFn}(_wx,_wz,${rvB}.grid,${rvB}.near,!0)<1/0&&${joFn}(${attrs},${vIdx},${td},${rvB},_wx,_wz));` +
            `if(!_v){let _cp=(_ri/${sub})*${st}+(_ci/${sub});${rp}[${vIdx}]=${td}.roadProximity[_cp];${si}[${vIdx}]=${td}.surfaceIndex[_cp]}` +
            `let _op=${rp}[${vIdx}],_re=${knFn}(_op);` +
            `if(_v&&_aqFn){` +
            `let _aq=_aqFn(_wx,_wz);` +
            `if(_aq){` +
            (skipAsphaltRouteRoad && corLookup
              ? `let _mr=_btCorMo(_wx,_wz).road,_skipRt=Boolean(_mr&&_mr.w>.5&&!_mr.n.brunnel&&!_mr.n.isTurnback&&(_mr.n.surfaceIndex??0)===0),_effRe=_skipRt?1:_re;`
              : `let _skipRt=!1,_effRe=_re;`) +
            `if(_fh&&_aq.edge<8&&(${wat}[${vIdx}]<=.2||_aq.edge<0)){` +
            `let _sh=(_aq.isPublic&&_aq.isPaved)?2.5:1,_u=_aq.edge<=_sh?0:(_aq.edge-_sh)/(8-_sh);` +
            `let _wH=(_u<=0?1:_u>=1?0:1-_u*_u*(3-2*_u))*_effRe,_ty=_aq.y;` +
            `_fh[${vIdx}]=_fh[${vIdx}]*(1-_wH)+_ty*_wH;` +
            `if((_skipRt||_op>=0)&&_aq.edge<-.05){let _rc=Math.min(1,(-.05-_aq.edge)/.35);_fh[${vIdx}]-=.035*_rc}` +
            `}` +
            `if(_aq.pubEdge!==void 0&&_aq.pubEdge<_op){` +
            `${rp}[${vIdx}]=_aq.pubEdge;${si}[${vIdx}]=_aq.pubSurf;if(_rd)_rd[${vIdx}]=_aq.pubAlongDist;` +
            `if(_aq.pubEdge<3&&(_skipRt||_op>=0)&&${td}.sampleAttribute)${urb}[${vIdx}]=${td}.sampleAttribute(${td}.urban,_aq.pubCx-${wx},_aq.pubCz-${wz})` +
            `}` +
            `let _wa=(_aq.isPublic&&_aq.isPaved)?(_aq.edge<=.3?1:_aq.edge<2.2?1-.5*((_aq.edge-.3)/1.9):_aq.edge<5.5?.5*(1-(_aq.edge-2.2)/3.3):0):(_aq.edge<=.2?1:_aq.edge<4?1-(_aq.edge-.2)/3.8:0);` +
            `if(!_skipRt&&_op<0)${ambR}[${vIdx}]=0;else ${ambR}[${vIdx}]=Math.max(${ambR}[${vIdx}],_wa);` +
            `if(_aq.dist<_aq.hw+4)${attrs}.treeDensity[${vIdx}]=0` +
            `}else if(_re<1){${ambR}[${vIdx}]*=_re}` +
            `}else{if(_re<1&&(${ambR}[${vIdx}]*=_re),_v&&${ambG}&&_op>=0&&${wat}[${vIdx}]<=0&&(${qSegFn}(_wx,_wz,${ambG},${hitObj}),${hitObj}.dist<${hitObj}.hw+${hoC})){let _t=Math.max(0,(${hitObj}.dist-${hitObj}.hw)/${hoC});${ambR}[${vIdx}]=Math.max(${ambR}[${vIdx}],(1-_t)*_re)}}` +
            `${rp}[${vIdx}]<0&&(${wat}[${vIdx}]=0);` +
            `${batchFn}(${shSrc},${shDst},0,${res},${cs},${hs},_lx,_lz);` +
            `${strmFn}(${attrs}.stream,${vIdx},${shDst}[0][0],${shDst}[1][0])` +
            `}}`
          );
        })(),
      [],
      []
    );
    if (r2 === out) fineOk = false;
    out = r2;

    const r3 = applyRule(
      out,
      'mesh.ambientBorderOoCo',
      /function ([\w$]+)\(([\w$]+),([\w$]+),([\w$]+),([\w$]+)\)\{return ([\w$]+)\(\2,\3,\4,\5\)\.drawn\}var ([\w$]+)=([\w$]+)\(\);function ([\w$]+)\(([\w$]+),([\w$]+),([\w$]+)\)\{let\{fineRes:([\w$]+),fineCellSize:([\w$]+),halfSize:([\w$]+),cellSize:([\w$]+)\}=\10,([\w$]+)=\11\*\14-\15,([\w$]+)=\12\*\14-\15,([\w$]+)=\11===0\|\|\11===\13\?([\w$]+)\(\10,\17,\18,\16,0\):\(\1\(\10,\11-1,\12,\7\)-\1\(\10,\11\+1,\12,\7\)\)\/\(2\*\14\),([\w$]+)=\12===0\|\|\12===\13\?\20\(\10,\17,\18,\16,1\):\(\1\(\10,\11,\12-1,\7\)-\1\(\10,\11,\12\+1,\7\)\)\/\(2\*\14\),([\w$]+)=Math\.sqrt\(\19\*\19\+1\+\21\*\21\);return\[\19\/\22,1\/\22,\21\/\22\]\}/,
      (_, ooFn, eArg, fcArg, frArg, outArg, urFn, soVar, _drFn, coFn, cCtx, cFc, cFr, fRes, fCs, hSz, cSz, lxVar, lzVar, lVar, loFn, uVar, dVar) =>
        (corLookup ? `function _btCorCo(x,z){return ${corLookup}(x,z,${corVar})}` : '') +
        `function _btSampCo(a,r,c,h,x,z){return ${sampleAttrFn}(a,r,c,h,x,z)}` +
        `function _btKnCo(d){return ${knFn}(d)}` +
        `function ${ooFn}(${eArg},${fcArg},${frArg},${outArg}){` +
        `let _h=${urFn}(${eArg},${fcArg},${frArg},${outArg}).drawn;` +
        `let _aqFn=${eArg}._btAmbQuery;` +
        `if(_aqFn){` +
        `let _lx=${fcArg}*${eArg}.fineCellSize-${eArg}.halfSize,_lz=${frArg}*${eArg}.fineCellSize-${eArg}.halfSize;` +
        `let _wx=${eArg}.worldX+_lx,_wz=${eArg}.worldZ+_lz,_aq=_aqFn(_wx,_wz);` +
        `if(_aq){` +
        `let _mr=${outArg}.match,_op=_mr?${outArg}.roadProximity:64;` +
        (skipAsphaltRouteRoad
          ? `let _skipRt=Boolean(_mr&&_mr.w>.5&&!_mr.n.brunnel&&!_mr.n.isTurnback&&(_mr.n.surfaceIndex??0)===0),_effRe=_skipRt?1:_btKnCo(_op);`
          : `let _skipRt=!1,_effRe=_btKnCo(_op);`) +
        `let _wat=${eArg}._btWater?_btSampCo(${eArg}._btWater,${eArg}.res,${eArg}.cellSize,${eArg}.halfSize,Math.max(-${eArg}.halfSize,Math.min(${eArg}.halfSize,_lx)),Math.max(-${eArg}.halfSize,Math.min(${eArg}.halfSize,_lz))):(${outArg}.submerged?1:0);` +
        `if(_aq.edge<8&&(_wat<=.2||_aq.edge<0)){` +
        `let _sh=(_aq.isPublic&&_aq.isPaved)?2.5:1,_u=_aq.edge<=_sh?0:(_aq.edge-_sh)/(8-_sh);` +
        `let _wH=(_u<=0?1:_u>=1?0:1-_u*_u*(3-2*_u))*_effRe;_h=_h*(1-_wH)+_aq.y*_wH;` +
        `if((_skipRt||_op>=0)&&_aq.edge<-.05){let _rc=Math.min(1,(-.05-_aq.edge)/.35);_h-=.035*_rc}` +
        `}` +
        `if(_aq.pubEdge!==void 0&&_aq.pubEdge<_op){` +
        `${outArg}.roadProximity=_aq.pubEdge;${outArg}.surfaceIndex=_aq.pubSurf;${outArg}.routeDist=_aq.pubAlongDist;if(!${outArg}.match)${outArg}.match={_btAmb:!0}` +
        `}` +
        `}}return _h}` +
        `var ${soVar}=${_drFn}();` +
        `function ${coFn}(${cCtx},${cFc},${cFr}){` +
        `let{fineRes:${fRes},fineCellSize:${fCs},halfSize:${hSz},cellSize:${cSz}}=${cCtx},${lxVar}=${cFc}*${fCs}-${hSz},${lzVar}=${cFr}*${fCs}-${hSz};` +
        `let _aqFn=${cCtx}._btAmbQuery;` +
        `if(_aqFn){` +
        `let _wx=${cCtx}.worldX+${lxVar},_wz=${cCtx}.worldZ+${lzVar},_q0=_aqFn(_wx,_wz);` +
        `let _near=(_q0&&_q0.edge<9.5)||((_q0=_aqFn(_wx-${fCs},_wz))&&_q0.edge<8)||((_q0=_aqFn(_wx+${fCs},_wz))&&_q0.edge<8)||((_q0=_aqFn(_wx,_wz-${fCs}))&&_q0.edge<8)||((_q0=_aqFn(_wx,_wz+${fCs}))&&_q0.edge<8);` +
        `if(_near){` +
        `let _evalH=(px,pz)=>{` +
        `let _bh=${cCtx}.rawOutside(px-${cCtx}.worldX,pz-${cCtx}.worldZ);` +
        (corLookup ? `let _co=_btCorCo(px,pz),_mr=_co.road;` : `let _co=null,_mr=null;`) +
        `let _op=_mr?_mr.e:64;` +
        (skipAsphaltRouteRoad
          ? `let _skipRt=Boolean(_mr&&_mr.w>.5&&!_mr.n.brunnel&&!_mr.n.isTurnback&&(_mr.n.surfaceIndex??0)===0);`
          : `let _skipRt=!1;`) +
        `if(_mr&&_mr.w>.5&&!_mr.n.brunnel&&_mr.d<35.2){` +
        `let _w=Math.max(0,1-Math.max(0,_mr.d-3.2)/32),_sm=_w*_w*(3-2*_w)*_mr.w;_bh=_bh*(1-_sm)+(_mr.p.y-.02)*_sm;` +
        `if(_mr.d<4.2){_bh+=(_mr.p.y-.1-_bh)*_co.weight}` +
        `}` +
        `let _aq=_aqFn(px,pz);` +
        `if(_aq&&_aq.edge<8){` +
        `let _wat=${cCtx}._btWater?_btSampCo(${cCtx}._btWater,${cCtx}.res,${cCtx}.cellSize,${cCtx}.halfSize,Math.max(-${hSz},Math.min(${hSz},px-${cCtx}.worldX)),Math.max(-${hSz},Math.min(${hSz},pz-${cCtx}.worldZ))):0;` +
        `if(_wat<=.2||_aq.edge<0){` +
        `let _effRe=_skipRt?1:_btKnCo(_op),_sh=(_aq.isPublic&&_aq.isPaved)?2.5:1,_u=_aq.edge<=_sh?0:(_aq.edge-_sh)/(8-_sh);` +
        `let _wH=(_u<=0?1:_u>=1?0:1-_u*_u*(3-2*_u))*_effRe;_bh=_bh*(1-_wH)+_aq.y*_wH;` +
        `if((_skipRt||_op>=0)&&_aq.edge<-.05){let _rc=Math.min(1,(-.05-_aq.edge)/.35);_bh-=.035*_rc}` +
        `}}return _bh};` +
        `let _gx=(_evalH(_wx-${fCs},_wz)-_evalH(_wx+${fCs},_wz))/(2*${fCs}),_gz=(_evalH(_wx,_wz-${fCs})-_evalH(_wx,_wz+${fCs}))/(2*${fCs}),_gd=Math.sqrt(_gx*_gx+1+_gz*_gz);` +
        `return[_gx/_gd,1/_gd,_gz/_gd]}}` +
        `let ${lVar}=${cFc}===0||${cFc}===${fRes}?${loFn}(${cCtx},${lxVar},${lzVar},${cSz},0):(${ooFn}(${cCtx},${cFc}-1,${cFr},${soVar})-${ooFn}(${cCtx},${cFc}+1,${cFr},${soVar}))/(2*${fCs}),` +
        `${uVar}=${cFr}===0||${cFr}===${fRes}?${loFn}(${cCtx},${lxVar},${lzVar},${cSz},1):(${ooFn}(${cCtx},${cFc},${cFr}-1,${soVar})-${ooFn}(${cCtx},${cFc},${cFr}+1,${soVar}))/(2*${fCs}),` +
        `${dVar}=Math.sqrt(${lVar}*${lVar}+1+${uVar}*${uVar});return[${lVar}/${dVar},1/${dVar},${uVar}/${dVar}]}`,
      [],
      []
    );
    if (r3 === out) fineOk = false;
    out = r3;

    (fineOk ? applied : missed).push('mesh.fineAmbientSidewalks');
  } else {
    missed.push('mesh.fineAmbientSidewalks');
  }

  // 3. Qc(): draw rail first, then narrow -> wide roads (with T-stem ties broken before through-roads)
  //    so major/through roads paint over minor side-street ends, and collect marked ambient polylines
  //    in ctx._mp for direct edge-line & intersection masking.
  out = applyRule(
    out,
    'mesh.sortByHierarchy',
    /async function ([\w$]+)\(\{polylines:([\w$]+),land:([\w$]+),worldX:([\w$]+),worldZ:([\w$]+),halfSize:([\w$]+),task:([\w$]+)\}\)\{let ([\w$]+)=\{worldX:\4,worldZ:\5,halfSize:\6,land:\3\},([\w$]+)=\[\],([\w$]+)=\[\],([\w$]+)=0;for\(let \3 of \2\)/,
    (_, fn, polys, land, wx, wz, hs, tsk, ctx, arrR, arrS, cnt) =>
      `async function ${fn}({polylines:${polys},land:${land},worldX:${wx},worldZ:${wz},halfSize:${hs},task:${tsk},_ambQ}){` +
      `let _mp=[];for(let _p of ${polys}){if(_p.subtype!==\`rail\`&&(_p.surfaceIndex===0||_p.surfaceIndex===1||_p.surfaceIndex===6)&&_p.roadClass!==\`service\`&&_p.roadClass!==\`living_street\`&&_p.hw*2>=4.4){let _q=_p.points,_x0=1e9,_z0=1e9,_x1=-1e9,_z1=-1e9;for(let _pt of _q){if(_pt.x<_x0)_x0=_pt.x;if(_pt.x>_x1)_x1=_pt.x;if(_pt.z<_z0)_z0=_pt.z;if(_pt.z>_z1)_z1=_pt.z}_mp.push({p:_p,x0:_x0,z0:_z0,x1:_x1,z1:_z1})}}` +
      `let ${ctx}={worldX:${wx},worldZ:${wz},halfSize:${hs},land:${land},_mp,_ambQ},${arrR}=[],${arrS}=[],${cnt}=0;` +
      `for(let ${land} of [...${polys}].sort((a,b)=>(a.subtype===\`rail\`?-1:a.hw*100-(a.jStart?1:0)-(a.jEnd?1:0))-(b.subtype===\`rail\`?-1:b.hw*100-(b.jStart?1:0)-(b.jEnd?1:0))))`,
    applied,
    missed
  );

  // 4. tl(): per-edge route junction fitting + curve-aware direct overlap masking of edge lines
  //    & crossing center dashes against both Main Route and other paved ambient roads (ctx._mp).
  if (mCor) {
    const corLookup = mCor[1];
    const corVar = mCor[2];
    out = applyRule(
      out,
      'mesh.miterRouteJunctions',
      /function ([\w$]+)\(([\w$]+),([\w$]+),\{hw:([\w$]+),surface:([\w$]+)\}\)\{let ([\w$]+)=\3\.length,([\w$]+)=new ([\w$]+)\(\{ox:\3\[0\]\.x,oz:\3\[0\]\.z,fields:([\w$]+)\}\),([\w$]+)=\[\],([\w$]+)=\[\],([\w$]+)=0;for\(let ([\w$]+)=0;[\s\S]*?return\{mesh:\7,left:\10,right:\11\}\}/,
      (orig, fn, ctx, pts, hw, surf, len, mesh, meshCls, fields, leftArr, rightArr, dist, idx) => {
        const loopHdr = `for(let ${idx}=0;${idx}<${len};${idx}++){`;
        const loopStart = orig.indexOf(loopHdr);
        const vIdx = orig.indexOf(`${mesh}.vertex(`);
        const triIdx = orig.indexOf(`for(let `, vIdx);
        if (loopStart === -1 || vIdx == -1 || triIdx == -1) return orig;

        const bodyPlusUv = orig.slice(loopStart + loopHdr.length, vIdx);
        const mUv = bodyPlusUv.match(/let ([\w$]+)=[\w$]+\/([\w$]+);$/);
        if (!mUv) return orig;
        const body = bodyPlusUv.slice(0, mUv.index);
        const uvDiv = mUv[2];

        const mBody = body.match(/let ([\w$]+)=[^,;]+,([\w$]+),([\w$]+);[\s\S]*?,([\w$]+)=Array\.isArray\([^)]+\)\?[^:]+:[^,]+,([\w$]+)=[^,]+,([\w$]+)=[^,]+,([\w$]+)=[^,]+,([\w$]+)=[^,]+,([\w$]+)=[\w$]+\.land\.getSurfaceHeightBeyond\([^)]+\),([\w$]+)=[\w$]+\.land\.getSurfaceHeightBeyond\([^)]+\),([\w$]+)=[^,]+,([\w$]+),([\w$]+);/);
        if (!mBody) return orig;
        const [, , dVar, fVar, gHw, lx, lz, rx, rz, lTerY, rTerY, , ly, ry] = mBody;

        const pushTail = orig.slice(vIdx, triIdx);
        const mNorm = pushTail.match(/\{n:([\w$]+),uv:/);
        if (!mNorm) return orig;
        const norm = mNorm[1];
        const triAndRet = orig.slice(triIdx);

        return (
          `function _btCorTl(x,z){return ${corLookup}(x,z,${corVar})}` +
          `function ${fn}(${ctx},${pts},{hw:${hw},surface:${surf},routeStart:_rs,routeEnd:_re,finishLineDist:_jfld,_self:_sp}){` +
          `let _mp=(${ctx}&&${ctx}._mp)||[];` +
          `let _op=[],_x0=1e9,_z0=1e9,_x1=-1e9,_z1=-1e9,_mh=Array.isArray(${hw})?${hw}[0]:${hw};` +
          `for(let _pt of ${pts}){if(_pt.x<_x0)_x0=_pt.x;if(_pt.x>_x1)_x1=_pt.x;if(_pt.z<_z0)_z0=_pt.z;if(_pt.z>_z1)_z1=_pt.z}` +
          `let _mkQ=(_pt,_nxt,_info,_hw,_isS)=>{` +
          `let _dx=_isS?(_nxt.x-_pt.x):(_pt.x-_nxt.x),_dz=_isS?(_nxt.z-_pt.z):(_pt.z-_nxt.z),_sl=Math.hypot(_dx,_dz);if(_sl<.01)return null;` +
          `_dx/=_sl;_dz/=_sl;let _nx=-_dz,_nz=_dx,_dir=_isS?-1:1,_wh=Math.max(.5,_hw-.22);` +
          `return[_pt.x+_nx*_wh+_dx*(_info.tL+.5*_dir),_pt.z+_nz*_wh+_dz*(_info.tL+.5*_dir),_nxt.x+_nx*_wh,_nxt.z+_nz*_wh,_nxt.x-_nx*_wh,_nxt.z-_nz*_wh,_pt.x-_nx*_wh+_dx*(_info.tR+.5*_dir),_pt.z-_nz*_wh+_dz*(_info.tR+.5*_dir)]` +
          `};` +
          `let _inT=(_px,_pz,_ax,_az,_bx,_bz,_cx,_cz)=>{let _d1=(_px-_bx)*(_az-_bz)-(_ax-_bx)*(_pz-_bz),_d2=(_px-_cx)*(_bz-_cz)-(_bx-_cx)*(_pz-_cz),_d3=(_px-_ax)*(_cz-_az)-(_cx-_ax)*(_pz-_az);return !((_d1<0||_d2<0||_d3<0)&&(_d1>0||_d2>0||_d3>0))};` +
          `for(let _m of _mp){` +
          `if(_m.p!==_sp&&_m.x1+_m.p.hw+8>=_x0-_mh&&_m.x0-_m.p.hw-8<=_x1+_mh&&_m.z1+_m.p.hw+8>=_z0-_mh&&_m.z0-_m.p.hw-8<=_z1+_mh){` +
          `let _qs=[],_mq=_m.p.points;` +
          `if(_mq.length>=2){if(_m.p.routeStart){let _q=_mkQ(_mq[0],_mq[1],_m.p.routeStart,_m.p.hw,!0);if(_q)_qs.push(_q)}if(_m.p.routeEnd){let _q=_mkQ(_mq[_mq.length-1],_mq[_mq.length-2],_m.p.routeEnd,_m.p.hw,!1);if(_q)_qs.push(_q)}}` +
          `_op.push({..._m,qs:_qs})}}` +
          `let _hit=(ex,ez)=>{` +
          (skipAsphaltRouteRoad
            ? `let _mr=_btCorTl(ex,ez);if(_mr.road&&_mr.road.w>.5&&!_mr.road.n.brunnel&&(_mr.road.n.isTurnback||(_mr.road.n.surfaceIndex??0)!==0)&&_mr.road.e<-.20)return !0;`
            : `let _mr=_btCorTl(ex,ez);if(_mr.road&&_mr.road.w>.5&&!_mr.road.n.brunnel&&_mr.road.e<-.20)return !0;`) +
          `for(let _m of _op){` +
          `let _th=_m.p.hw-.22;if(ex<_m.x0-_th-5||ex>_m.x1+_th+5||ez<_m.z0-_th-5||ez>_m.z1+_th+5)continue;` +
          `for(let _q of _m.qs)if(_inT(ex,ez,_q[0],_q[1],_q[2],_q[3],_q[4],_q[5])||_inT(ex,ez,_q[0],_q[1],_q[4],_q[5],_q[6],_q[7]))return !0;` +
          `let _q=_m.p.points;` +
          `for(let _k=0;_k<_q.length-1;_k++){` +
          `let _ax=_q[_k].x,_az=_q[_k].z,_bx=_q[_k+1].x,_bz=_q[_k+1].z,_sx=_bx-_ax,_sz=_bz-_az,_l2=_sx*_sx+_sz*_sz;if(_l2<1e-6)continue;` +
          `let _sl=Math.sqrt(_l2),_u=Math.max(0,Math.min(1,((ex-_ax)*_sx+(ez-_az)*_sz)/_l2));` +
          `if((_k===0&&!_m.p.routeStart&&_u*_sl<.6)||(_k===_q.length-2&&!_m.p.routeEnd&&(_sl*(1-_u))<.6))continue;` +
          `if(Math.hypot(ex-(_ax+_sx*_u),ez-(_az+_sz*_u))<_th)return !0` +
          `}}return !1};` +
          `if(${pts}.length>=2){` +
          `let _cum=[0];for(let _i=1;_i<${pts}.length;_i++)_cum.push(_cum[_i-1]+Math.hypot(${pts}[_i].x-${pts}[_i-1].x,${pts}[_i].z-${pts}[_i-1].z));` +
          `let _tot=_cum[_cum.length-1],_guardS=_rs?Math.max(0,_rs.tL,_rs.tR)+.5:0,_guardE=_tot-(_re?Math.max(0,-_re.tL,-_re.tR)+.5:0);` +
          `let _sc=[];` +
          `for(let _i=0;_i<${pts}.length-1;_i++){` +
          `let _s0=_cum[_i],_s1=_cum[_i+1],_sl=_s1-_s0;_sc.push(_s0);` +
          `if(_sl>5.2){let _st=Math.ceil(_sl/5);for(let _k=1;_k<_st;_k++){let _ns=_s0+_sl*(_k/_st);if(_ns>_guardS&&_ns<_guardE)_sc.push(_ns)}}` +
          `}_sc.push(_tot);` +
          `if(_sc.length>${pts}.length){` +
          `let _np=[],_nh=Array.isArray(${hw})?[]:null,_si=0;` +
          `for(let _s of _sc){while(_si<_cum.length-2&&_s>_cum[_si+1]+1e-6)_si++;let _s0=_cum[_si],_s1=_cum[_si+1],_t=_s1>_s0?Math.max(0,Math.min(1,(_s-_s0)/(_s1-_s0))):0,_p0=${pts}[_si],_p1=${pts}[_si+1];_np.push({x:_p0.x+(_p1.x-_p0.x)*_t,z:_p0.z+(_p1.z-_p0.z)*_t});if(_nh){let _h0=${hw}[_si],_h1=${hw}[_si+1];_nh.push(_h0+(_h1-_h0)*_t)}}` +
          `${pts}=_np;if(_nh)${hw}=_nh` +
          `}}` +
          `let ${len}=${pts}.length,${mesh}=new ${meshCls}({ox:${pts}[0].x,oz:${pts}[0].z,fields:${fields}}),${leftArr}=[],${rightArr}=[],${dist}=0,_ring=[];` +
          loopHdr +
          body +
          `if(${ctx}&&${ctx}._ambQ){let _ql=${ctx}._ambQ(${lx},${lz}),_qr=${ctx}._ambQ(${rx},${rz});if(_ql&&_ql.y>${lTerY}&&_ql.y-${lTerY}<.12)${ly}=Math.max(${ly},_ql.y);if(_qr&&_qr.y>${rTerY}&&_qr.y-${rTerY}<.12)${ry}=Math.max(${ry},_qr.y)}` +
          `let _rj=${idx}===0?_rs:${idx}===${len}-1?_re:null,_uvL=${dist}/${uvDiv},_uvR=${dist}/${uvDiv};` +
          `if(_rj){` +
          `if(_rj.tL){${lx}+=${dVar}*_rj.tL;${lz}+=${fVar}*_rj.tL;_uvL=(${dist}+_rj.tL)/${uvDiv}}` +
          `if(_rj.tR){${rx}+=${dVar}*_rj.tR;${rz}+=${fVar}*_rj.tR;_uvR=(${dist}+_rj.tR)/${uvDiv}}` +
          `${lTerY}=${ctx}.land.getSurfaceHeightBeyond(${lx},${lz});${rTerY}=${ctx}.land.getSurfaceHeightBeyond(${rx},${rz});` +
          `if(Math.abs(${lTerY}-_rj.py)<2)${ly}=_rj.py-.010;` +
          `if(Math.abs(${rTerY}-_rj.py)<2)${ry}=_rj.py-.010;` +
          `}` +
          `else{` +
          `let _mL=_btCorTl(${lx},${lz}).road,_mR=_btCorTl(${rx},${rz}).road;` +
          (skipAsphaltRouteRoad
            ? `if(_mL&&_mL.w>.5&&!_mL.n.brunnel&&_mL.e<-.15&&Math.abs(${ly}-_mL.p.y)<2)${ly}=((_mL.n.surfaceIndex??0)===0&&!_mL.n.isTurnback)?_mL.p.y:Math.min(${ly},_mL.p.y-.010);` +
              `if(_mR&&_mR.w>.5&&!_mR.n.brunnel&&_mR.e<-.15&&Math.abs(${ry}-_mR.p.y)<2)${ry}=((_mR.n.surfaceIndex??0)===0&&!_mR.n.isTurnback)?_mR.p.y:Math.min(${ry},_mR.p.y-.010);`
            : `if(_mL&&_mL.w>.5&&!_mL.n.brunnel&&_mL.e<-.15&&Math.abs(${ly}-_mL.p.y)<2)${ly}=Math.min(${ly},_mL.p.y-.010);` +
              `if(_mR&&_mR.w>.5&&!_mR.n.brunnel&&_mR.e<-.15&&Math.abs(${ry}-_mR.p.y)<2)${ry}=Math.min(${ry},_mR.p.y-.010);`) +
          `}` +
          (skipAsphaltRouteRoad
            ? `if(_sp?._btRouteAligned){let _route=_btCorTl((${lx}+${rx})*.5,(${lz}+${rz})*.5).road;if(_route&&_route.w>.5&&_route.d<2&&!_route.n.brunnel&&!_route.n.isTurnback&&(_route.n.surfaceIndex??0)===0&&Math.abs((${ly}+${ry})*.5-_route.p.y)<2){${ly}=${ry}=_route.p.y}}`
            : '') +
          `_ring.push({lx:${lx},ly:${ly},lz:${lz},rx:${rx},ry:${ry},rz:${rz},uvL:_uvL,uvR:_uvR,lT:${lTerY},rT:${rTerY},nx:-${fVar},nz:${dVar},off:Math.min(.22,${gHw})})` +
          `}` +
          `let _rows=[];` +
          `let _nearSeg=(_a,_b)=>{` +
          `let _mx=(_a.lx+_a.rx+_b.lx+_b.rx)*.25,_mz=(_a.lz+_a.rz+_b.lz+_b.rz)*.25,_sl=Math.hypot(_b.lx-_a.lx,_b.lz-_a.lz)+Math.hypot(_b.rx-_a.rx,_b.rz-_a.rz),_r=_sl*.5+_mh+8;` +
          (skipAsphaltRouteRoad
            ? `let _mr=_btCorTl(_mx,_mz).road;if(_mr&&_mr.w>.5&&!_mr.n.brunnel&&(_mr.n.isTurnback||(_mr.n.surfaceIndex??0)!==0)&&_mr.e<_mh+8)return !0;`
            : `let _mr=_btCorTl(_mx,_mz).road;if(_mr&&_mr.w>.5&&!_mr.n.brunnel&&_mr.e<_mh+8)return !0;`) +
          `for(let _m of _op)if(_m.x1+_m.p.hw+5>=_mx-_r&&_m.x0-_m.p.hw-5<=_mx+_r&&_m.z1+_m.p.hw+5>=_mz-_r&&_m.z0-_m.p.hw-5<=_mz+_r)return !0;` +
          `return !1};` +
          `let _edgeHit=(_a,_b,_u)=>{` +
          `let _ex=_a.lx+(_b.lx-_a.lx)*_u,_ez=_a.lz+(_b.lz-_a.lz)*_u,_nx=_a.nx+(_b.nx-_a.nx)*_u,_nz=_a.nz+(_b.nz-_a.nz)*_u,_nl=Math.hypot(_nx,_nz);if(_nl>1e-5){_nx/=_nl;_nz/=_nl}` +
          `let _of=_a.off+(_b.off-_a.off)*_u,_rx=_a.rx+(_b.rx-_a.rx)*_u,_rz=_a.rz+(_b.rz-_a.rz)*_u;` +
          `return(_hit(_ex-_nx*_of,_ez-_nz*_of)?1:0)|(_hit(_rx+_nx*_of,_rz+_nz*_of)?2:0)` +
          `};` +
          `let _sRun=0;` +
          `for(let _k=0;_k<_ring.length-1;_k++){` +
          `let _a=_ring[_k],_b=_ring[_k+1],_sL=Math.hypot(_b.lx-_a.lx,_b.lz-_a.lz),_sR=Math.hypot(_b.rx-_a.rx,_b.rz-_a.rz),_sl=Math.max(_sL,_sR,1e-4);` +
          `let _us=[0];` +
          `if(_jfld>=0&&_nearSeg(_a,_b)&&_sl>.05){` +
          `let _sc=new Set([0]),_st=Math.max(1,Math.ceil(_sl/.75)),_pm=_edgeHit(_a,_b,0),_pu=0;` +
          `for(let _i=1;_i<=_st;_i++){` +
          `let _nu=_i/_st,_nm=_edgeHit(_a,_b,_nu);` +
          `if(_i<_st)_sc.add(_nu);` +
          `if(_nm!==_pm){let _lo=_pu,_hi=_nu;for(let _it=0;_it<5;_it++){let _md=(_lo+_hi)*.5;_edgeHit(_a,_b,_md)===_pm?(_lo=_md):(_hi=_md)}let _tu=(_lo+_hi)*.5,_du=Math.min(.25,.03/_sl);for(let _v of[_tu-_du,_tu+_du])if(_v>.002&&_v<.998)_sc.add(_v)}` +
          `_pm=_nm;_pu=_nu` +
          `}` +
          `let _fc=[];for(let _v of[..._sc].sort((p,q)=>p-q))if(!_fc.length||(_v-_fc[_fc.length-1])*_sl>.015)_fc.push(_v);_us=_fc` +
          `}` +
          `for(let _u of _us){` +
          `let _m=_jfld>=0?_edgeHit(_a,_b,_u):0,_iL=(_m&1)!==0,_iR=(_m&2)!==0;` +
          `let _fL=_jfld<0?_jfld:(_iL?-1e5:(_iR?1e6:_jfld)),_fR=_jfld<0?_jfld:(_iR?-1e5:(_iL?1e6:_jfld));` +
          `_rows.push({lx:_a.lx+(_b.lx-_a.lx)*_u,ly:_a.ly+(_b.ly-_a.ly)*_u,lz:_a.lz+(_b.lz-_a.lz)*_u,rx:_a.rx+(_b.rx-_a.rx)*_u,ry:_a.ry+(_b.ry-_a.ry)*_u,rz:_a.rz+(_b.rz-_a.rz)*_u,uvL:_a.uvL+(_b.uvL-_a.uvL)*_u,uvR:_a.uvR+(_b.uvR-_a.uvR)*_u,lT:_a.lT+(_b.lT-_a.lT)*_u,rT:_a.rT+(_b.rT-_a.rT)*_u,fL:_fL,fR:_fR,s:_sRun+_sl*_u})` +
          `}_sRun+=_sl}` +
          `if(_ring.length){` +
          `let _z=_ring[_ring.length-1],_m=_jfld>=0?_edgeHit(_z,_z,0):0,_iL=(_m&1)!==0,_iR=(_m&2)!==0;` +
          `let _fL=_jfld<0?_jfld:(_iL?-1e5:(_iR?1e6:_jfld)),_fR=_jfld<0?_jfld:(_iR?-1e5:(_iL?1e6:_jfld));` +
          `_rows.push({lx:_z.lx,ly:_z.ly,lz:_z.lz,rx:_z.rx,ry:_z.ry,rz:_z.rz,uvL:_z.uvL,uvR:_z.uvR,lT:_z.lT,rT:_z.rT,fL:_fL,fR:_fR,s:_sRun})` +
          `}` +
          `if(_jfld>=0){for(let _k of['fL','fR']){let _i=0;while(_i<_rows.length){if(_rows[_i][_k]>0){let _j=_i;while(_j+1<_rows.length&&_rows[_j+1][_k]>0)_j++;if(_i>0&&_j<_rows.length-1&&_rows[_j].s-_rows[_i].s<1.8){for(let _t=_i;_t<=_j;_t++)_rows[_t][_k]=-1e5}_i=_j+1}else _i++}}}` +
          `for(let _w of _rows){` +
          `${mesh}.vertex(_w.lx,_w.ly,_w.lz,{n:${norm},uv:[1,_w.uvL],...${surf},finishLineDist:_w.fL}),` +
          `${mesh}.vertex(_w.rx,_w.ry,_w.rz,{n:${norm},uv:[0,_w.uvR],...${surf},finishLineDist:_w.fR}),` +
          `${leftArr}.push({x:_w.lx,y:_w.ly,z:_w.lz,terrainY:_w.lT}),` +
          `${rightArr}.push({x:_w.rx,y:_w.ry,z:_w.rz,terrainY:_w.rT})` +
          `}` +
          `for(let _t=0;_t<_rows.length-1;_t++){let _v=_t*2;${mesh}.tri(_v,_v+2,_v+1),${mesh}.tri(_v+2,_v+3,_v+1)}return{mesh:${mesh},left:${leftArr},right:${rightArr}}}`
        );
      },
      applied,
      missed
    );
  } else {
    missed.push('mesh.miterRouteJunctions');
  }

  // 5. gd().frame(): push near meshes (ambientRoad) BEFORE route meshes (main road) across all tiles
  //    so the main route always renders cleanly on top of ambient road ends.
  out = applyRule(
    out,
    'mesh.drawAmbientBeforeRoute',
    /for\(let ([\w$]+) of ([\w$]+)\.resident\)\{let ([\w$]+)=\1\.detail\.current;\3\?\.lampPositions\.length>0&&([\w$]+)\.lampSources\.push\(\3\.lampPositions\);let ([\w$]+)=([\w$]+)\.visit\(\1\);\5\.update\(\[\3\]\);let ([\w$]+)=\5\.current;\7&&\(\4\.draws\.push\(\.\.\.\7\.route\),([\w$]+)\(\1,([\w$]+)\)<=\s*([\w$]+)&&\4\.draws\.push\(\.\.\.\7\.near\)\)\}/,
    'let _rt=[];for(let $1 of $2.resident){let $3=$1.detail.current;$3?.lampPositions.length>0&&$4.lampSources.push($3.lampPositions);let $5=$6.visit($1);$5.update([$3]);let $7=$5.current;$7&&($8($1,$9)<=$10&&$4.draws.push(...$7.near),_rt.push(...$7.route))}$4.draws.push(..._rt);',
    applied,
    missed
  );

  // 6a. hu(): compute clipped ambient polylines once (TDZ-safe via outer _td), pass to Jo(),
  //     and generate ambient streetlights + lampPositions on urban paved sidewalks.
  if (mUc && mOc && mCor) {
    const ICls = mUc[2];
    const enSet = mUc[3];
    const gcFn = mUc[4];
    const ocInset = mOc[1];
    const corLookup = mCor[1];
    const corVar = mCor[2];

    out = applyRule(
      out,
      'mesh.passAmbientToRoute',
      /async function ([\w$]+)\(\{carve:([\w$]+),land:([\w$]+),worldX:([\w$]+),worldZ:([\w$]+),size:([\w$]+),houseLikelihood:([\w$]+),task:([\w$]+),scope:([\w$]+)\}\)\{let\{tileData:([\w$]+)\}=\2,([\w$]+)=\6\/2,([\w$]+)=([\w$]+)\([^)]+\),([\w$]+)=\{road:\[\],bridgeRoad:\[\],[\s\S]{0,120}?\},([\w$]+)=\[\];if\(\12\.length>0\)\{[\s\S]{0,650}?Object\.assign\(\14,([\w$]+)\(([\w$]+)\)\)[\s\S]{0,400}?\}let ([\w$]+)=([\w$]+)\(\10\);if\(\18\.length>0\)\{let ([\w$]+)=await ([\w$]+)\(\{polylines:\18,land:\3,worldX:\4,worldZ:\5,halfSize:\11,task:\8\}\);Object\.assign\(\14,\20\),await \8\.yield\(\)\}/,
      (orig, _huFn, arg, landVar, wxVar, wzVar, _sz, _hl, _tsk, _scp, td, _hsVar, segsVar, _gFn, dVar, lampVar, joFn, aObj, pVar, guFn) => {
        const helpers =
          `function _btCorHu(x,z){return ${corLookup}(x,z,${corVar})}` +
          `function _btMakeLamp(x,z){return new ${ICls}({ox:x,oz:z})}` +
          `function _btHasLampSurf(s){return ${enSet}.has(s)}` +
          `function _btPushLamp(m,o){return ${gcFn}(m,o)}` +
          `function _btLampOff(){return ${ocInset}}`;
        let rep = orig
          .replace(`let{tileData:${td}}=${arg}`, `let{tileData:${td}}=${arg},_td=${td},_amb=null`)
          .replace(`Object.assign(${dVar},${joFn}(${aObj}))`, `(_amb=${guFn}(_td),Object.assign(${dVar},${joFn}({...${aObj},ambient:_amb})))`)
          .replace(`}let ${pVar}=${guFn}(${td});`, `}let ${pVar}=_amb??${guFn}(${td});`)
          .replace(`{polylines:${pVar},`, `{polylines:${pVar},_ambQ:_td._btAmbQuery,`);
        const lampBlock =
          `;if(${pVar}.length>0){` +
          `let _lm=_btMakeLamp(${wxVar},${wzVar}),_cor=${segsVar}.length>0,_poles=[];` +
          `for(let _i=0;_i<${lampVar}.length;_i+=3)_poles.push([${lampVar}[_i],${lampVar}[_i+2]]);` +
          `let _ki=0,_lo=_btLampOff();` +
          `for(let _ap of ${pVar}){` +
          `if(_ap.subtype===\`rail\`||!_btHasLampSurf(_ap.surfaceIndex??0)||_ap.roadClass===\`service\`||_ap.roadClass===\`living_street\`||_ap.hw*2<4.4)continue;` +
          `let _pts=_ap.points;if(_pts.length<2)continue;` +
          `let _cum=[0];for(let _k=1;_k<_pts.length;_k++)_cum.push(_cum[_k-1]+Math.hypot(_pts[_k].x-_pts[_k-1].x,_pts[_k].z-_pts[_k-1].z));` +
          `let _tot=_cum[_cum.length-1];if(_tot<18)continue;` +
          `let _sMin=(_ap.jStart||_ap.routeStart)?8:2,_sMax=_tot-((_ap.jEnd||_ap.routeEnd)?8:2),_si=0;` +
          `for(let _s=16;_s<_sMax;_s+=32){` +
          `if(_s<_sMin)continue;while(_si<_cum.length-2&&_s>_cum[_si+1])_si++;` +
          `let _s0=_cum[_si],_s1=_cum[_si+1],_dl=_s1-_s0;if(_dl<.01)continue;` +
          `let _t=(_s-_s0)/_dl,_p0=_pts[_si],_p1=_pts[_si+1];` +
          `let _cx=_p0.x+(_p1.x-_p0.x)*_t,_cz=_p0.z+(_p1.z-_p0.z)*_t,_dx=(_p1.x-_p0.x)/_dl,_dz=(_p1.z-_p0.z)/_dl;` +
          `let _nx=-_dz,_nz=_dx,_sd=(_ki++%2===0)?1:-1,_px=_cx+_nx*(_ap.hw+_lo)*_sd,_pz=_cz+_nz*(_ap.hw+_lo)*_sd;` +
          `if(!${landVar}.isInside(_px,_pz)||!${landVar}.hasSidewalkAt(_cx,_cz,_ap.surfaceIndex??0))continue;` +
          `if(_td.waterWeight&&_td.sampleAttribute&&_td.sampleAttribute(_td.waterWeight,_px-${wxVar},_pz-${wzVar})>.1)continue;` +
          (skipAsphaltRouteRoad
            ? `if(_cor){let _mr=_btCorHu(_px,_pz).road;if(_mr&&_mr.w>.5&&!_mr.n.brunnel&&((_mr.n.surfaceIndex??0)!==0||_mr.n.isTurnback)&&_mr.e<2.5)continue}`
            : `if(_cor){let _mr=_btCorHu(_px,_pz).road;if(_mr&&_mr.w>.5&&!_mr.n.brunnel&&_mr.e<2.5)continue}`) +
          `let _no=!1;for(let _op of ${pVar}){if(_op===_ap||_op.subtype===\`rail\`)continue;let _oq=_op.points;for(let _m=0;_m<_oq.length-1;_m++){let _ax=_oq[_m].x,_az=_oq[_m].z,_bx=_oq[_m+1].x,_bz=_oq[_m+1].z,_sx=_bx-_ax,_sz=_bz-_az,_l2=_sx*_sx+_sz*_sz,_u=_l2>1e-6?Math.max(0,Math.min(1,((_px-_ax)*_sx+(_pz-_az)*_sz)/_l2)):0;if(Math.hypot(_px-(_ax+_sx*_u),_pz-(_az+_sz*_u))<_op.hw+2.2){_no=!0;break}}if(_no)break}` +
          `if(_no)continue;` +
          `let _tc=!1;for(let _pl of _poles){if(Math.hypot(_px-_pl[0],_pz-_pl[1])<12){_tc=!0;break}}` +
          `if(_tc)continue;` +
          `let _py=${landVar}.getSurfaceHeight(_px,_pz);_poles.push([_px,_pz]);` +
          `${lampVar}.push(..._btPushLamp(_lm,{px:_px,py:_py,pz:_pz,armX:-_nx*_sd,armZ:-_nz*_sd}))` +
          `}}let _fin=_lm.finish();if(_fin)${dVar}.streetlight.push(_fin)}`;
        return helpers + rep + lampBlock;
      },
      applied,
      missed
    );
  } else {
    missed.push('mesh.passAmbientToRoute');
  }

  // 6b. Jo() + Yo(): break main route's white edge lines by direct point-in-road testing against
  //     all paved public ambient polylines AND their exact mitered routeStart/routeEnd trapezoids,
  //     subdividing curves smoothly (<= 0.75m + 0.08m transition brackets).
  out = applyRule(
    out,
    'mesh.routeJunctionOpenings',
    /function ([\w$]+)\(\{segments:([\w$]+),ox:([\w$]+),oz:([\w$]+)\}\)\{let ([\w$]+)=\[\],([\w$]+)=\[\];for\(let ([\w$]+) of \2\)\{let \2=\[\.\.\.([\w$]+)\(\7\.head,\7\.tail\)\];if\(\2\.length<2\)continue;let ([\w$]+)=([\w$]+)\(\7,\2,\{ox:\3,oz:\4\}\);\(\2\.some\(\2=>\2\.brunnel\)\?\6:\5\)\.push\(\9\)\}return\{road:\5,bridgeRoad:\6\}\}function \10\(\{road:([\w$]+),head:([\w$]+)\},([\w$]+),([\w$]+)\)\{let ([\w$]+)=\[\];for\(let \11 of \13\)([\w$]+)\(\11\)&&\15\.push\(\11\.d\);let ([\w$]+)=\(([\w$]+),\13\)=>\{let \14=Math\.abs\(\18-\13\);return \11\.looped\?Math\.min\(\14,\11\.length-\14\):\14\},([\w$]+)=new ([\w$]+)\(\{\.\.\.\14,fields:([\w$]+)\}\),([\w$]+)=\[0,1,0\],([\w$]+)=\12\.d;for\(let \11 of \13\)\{let \12=\11\.isTurnback\?-2:1e6;if\(\12>=0\)for\(let \13 of \15\)\12=Math\.min\(\12,\17\(\11\.d,\13\)\);let \13=\11\.surfaceIndex\?\?0,\14=([\w$]+)\(\13,\{finishLineDist:\12,concrete:\13===([\w$]+)\.concrete&&!\(\11\.brunnel>0\),flag:\11\.brunnel===-1\?-1:0\}\),([\w$]+)=\11\.n\.x\*\11\.halfWidth,([\w$]+)=\11\.n\.z\*\11\.halfWidth;([\w$]+)\(\11,\22\);let ([\w$]+)=\23\/([\w$]+);\19\.vertex\(\11\.p\.x\+\26,\11\.p\.y,\11\.p\.z\+\27,\{n:\22,uv:\[1,\29\],\.\.\.\14\}\),\19\.vertex\(\11\.p\.x-\26,\11\.p\.y,\11\.p\.z-\27,\{n:\22,uv:\[0,\29\],\.\.\.\14\}\),\23\+=\11\.nextDist\|\|0\}for\(let \11=0;\11<\13\.length-1;\11\+\+\)\{if\(\13\[\11\]\.brunnel>0\|\|\13\[\11\+1\]\.brunnel>0\)continue;let \12=\11\*2;\19\.tri\(\12,\12\+2,\12\+1\),\19\.tri\(\12\+2,\12\+3,\12\+1\)\}return \19\.finish\(\)\}/,
    (_, joFn, joSeg, joOx, joOz, rArr, iArr, aVar, uFn, oVar, yoFn, roadVar, headVar, nodesVar, optsVar, archArr, itFn, distFn, _dt, meshVar, meshCls, fieldsVar, normArr, dRun, seFn, ktObj, _lx, _lz, xoFn, _uv, uvDiv) =>
      `function ${joFn}({segments:${joSeg},ox:${joOx},oz:${joOz},ambient:_amb}){let ${rArr}=[],${iArr}=[];for(let ${aVar} of ${joSeg}){let _ns=[...${uFn}(${aVar}.head,${aVar}.tail)];if(_ns.length<2)continue;let ${oVar}=${yoFn}(${aVar},_ns,{ox:${joOx},oz:${joOz}},_amb);if(${oVar})(_ns.some(_n=>_n.brunnel)?${iArr}:${rArr}).push(${oVar})}return{road:${rArr},bridgeRoad:${iArr}}}` +
      `function ${yoFn}({road:${roadVar},head:${headVar}},${nodesVar},${optsVar},_amb){` +
      `let ${archArr}=[];for(let _e of ${nodesVar})${itFn}(_e)&&${archArr}.push(_e.d);` +
      `let ${distFn}=(_a,_b)=>{let _d=Math.abs(_a-_b);return ${roadVar}.looped?Math.min(_d,${roadVar}.length-_d):_d},` +
      `${meshVar}=new ${meshCls}({...${optsVar},fields:${fieldsVar}}),${normArr}=[0,1,0],${dRun}=${headVar}.d;` +
      `let _cum=[0];for(let _k=0;_k<${nodesVar}.length-1;_k++)_cum.push(_cum[_k]+(${nodesVar}[_k].nextDist||0));` +
      `let _targets=[];` +
      `if(_amb&&_amb.length){` +
      `let _mkQuad=(_pt,_nxt,_info,_hw,_isS)=>{` +
      `let _dx=_isS?(_nxt.x-_pt.x):(_pt.x-_nxt.x),_dz=_isS?(_nxt.z-_pt.z):(_pt.z-_nxt.z),_sl=Math.hypot(_dx,_dz);if(_sl<.01)return null;` +
      `_dx/=_sl;_dz/=_sl;let _nx=-_dz,_nz=_dx,_dir=_isS?-1:1,_wh=Math.max(.5,_hw-.22);` +
      `return[_pt.x+_nx*_wh+_dx*(_info.tL+.5*_dir),_pt.z+_nz*_wh+_dz*(_info.tL+.5*_dir),_nxt.x+_nx*_wh,_nxt.z+_nz*_wh,_nxt.x-_nx*_wh,_nxt.z-_nz*_wh,_pt.x-_nx*_wh+_dx*(_info.tR+.5*_dir),_pt.z-_nz*_wh+_dz*(_info.tR+.5*_dir)]` +
      `};` +
      `for(let _ap of _amb){` +
      `if(_ap.subtype===\`rail\`||(_ap.surfaceIndex!==0&&_ap.surfaceIndex!==1&&_ap.surfaceIndex!==6)||_ap.roadClass===\`service\`||_ap.roadClass===\`living_street\`||_ap.hw*2<4.4)continue;` +
      `let _pts=_ap.points;if(_pts.length<2)continue;` +
      `let _qs=[];if(_ap.routeStart){let _q=_mkQuad(_pts[0],_pts[1],_ap.routeStart,_ap.hw,!0);if(_q)_qs.push(_q)}if(_ap.routeEnd){let _q=_mkQuad(_pts[_pts.length-1],_pts[_pts.length-2],_ap.routeEnd,_ap.hw,!1);if(_q)_qs.push(_q)}` +
      `let _x0=1e9,_z0=1e9,_x1=-1e9,_z1=-1e9;` +
      `for(let _pt of _pts){if(_pt.x<_x0)_x0=_pt.x;if(_pt.x>_x1)_x1=_pt.x;if(_pt.z<_z0)_z0=_pt.z;if(_pt.z>_z1)_z1=_pt.z}` +
      `for(let _q of _qs)for(let _i=0;_i<8;_i+=2){if(_q[_i]<_x0)_x0=_q[_i];if(_q[_i]>_x1)_x1=_q[_i];if(_q[_i+1]<_z0)_z0=_q[_i+1];if(_q[_i+1]>_z1)_z1=_q[_i+1]}` +
      `_targets.push({ap:_ap,pts:_pts,qs:_qs,x0:_x0,z0:_z0,x1:_x1,z1:_z1})` +
      `}}` +
      `let _inTri=(_px,_pz,_ax,_az,_bx,_bz,_cx,_cz)=>{let _d1=(_px-_bx)*(_az-_bz)-(_ax-_bx)*(_pz-_bz),_d2=(_px-_cx)*(_bz-_cz)-(_bx-_cx)*(_pz-_cz),_d3=(_px-_ax)*(_cz-_az)-(_cx-_ax)*(_pz-_az);return !((_d1<0||_d2<0||_d3<0)&&(_d1>0||_d2>0||_d3>0))};` +
      `let _inAmb=(_ex,_ez,_replacement=false)=>{` +
      `for(let _tg of _targets){` +
      `if(_replacement&&!_tg.ap._btRouteAligned)continue;` +
      `let _th=_tg.ap.hw-.22;if(_ex<_tg.x0-_th-1||_ex>_tg.x1+_th+1||_ez<_tg.z0-_th-1||_ez>_tg.z1+_th+1)continue;` +
      `for(let _q of _tg.qs)if(_inTri(_ex,_ez,_q[0],_q[1],_q[2],_q[3],_q[4],_q[5])||_inTri(_ex,_ez,_q[0],_q[1],_q[4],_q[5],_q[6],_q[7]))return !0;` +
      `let _pts=_tg.pts;` +
      `for(let _m=0;_m<_pts.length-1;_m++){` +
      `let _ax=_pts[_m].x,_az=_pts[_m].z,_bx=_pts[_m+1].x,_bz=_pts[_m+1].z,_sx=_bx-_ax,_sz=_bz-_az,_l2=_sx*_sx+_sz*_sz;if(_l2<1e-6)continue;` +
      `let _sl=Math.sqrt(_l2),_u=Math.max(0,Math.min(1,((_ex-_ax)*_sx+(_ez-_az)*_sz)/_l2));` +
      `if(!_replacement&&((_m===0&&!_tg.ap.routeStart&&_u*_sl<.6)||(_m===_pts.length-2&&!_tg.ap.routeEnd&&_sl*(1-_u)<.6)))continue;` +
      `if(Math.hypot(_ex-(_ax+_sx*_u),_ez-(_az+_sz*_u))<_th)return !0` +
      `}}return !1};` +
      `let _maskAt=(_n0,_n1,_u)=>{` +
      `let _px=_n0.p.x+(_n1.p.x-_n0.p.x)*_u,_pz=_n0.p.z+(_n1.p.z-_n0.p.z)*_u;` +
      `let _nx=_n0.n.x+(_n1.n.x-_n0.n.x)*_u,_nz=_n0.n.z+(_n1.n.z-_n0.n.z)*_u,_nl=Math.hypot(_nx,_nz);if(_nl>1e-5){_nx/=_nl;_nz/=_nl}` +
      `let _hw=_n0.halfWidth+(_n1.halfWidth-_n0.halfWidth)*_u,_e=Math.max(.5,_hw-.22);` +
      `return(_inAmb(_px+_nx*_e,_pz+_nz*_e)?1:0)|(_inAmb(_px-_nx*_e,_pz-_nz*_e)?2:0)` +
      `};` +
      `let _rRows=[];` +
      `let _emit=(_n0,_n1,_u,_sAbs)=>{` +
      `let _px=_n0.p.x+(_n1.p.x-_n0.p.x)*_u,_py=_n0.p.y+(_n1.p.y-_n0.p.y)*_u,_pz=_n0.p.z+(_n1.p.z-_n0.p.z)*_u;` +
      `let _nx=_n0.n.x+(_n1.n.x-_n0.n.x)*_u,_nz=_n0.n.z+(_n1.n.z-_n0.n.z)*_u,_nl=Math.hypot(_nx,_nz);if(_nl>1e-5){_nx/=_nl;_nz/=_nl}` +
      `let _hw=_n0.halfWidth+(_n1.halfWidth-_n0.halfWidth)*_u,_dVal=_n0.d+(_n1.d-_n0.d)*_u;` +
      `let _src=_u<.5?_n0:_n1,_tBase=_src.isTurnback?-2:1e6;if(_tBase>=0)for(let _a of ${archArr})_tBase=Math.min(_tBase,${distFn}(_dVal,_a));` +
      `let _fL=_tBase,_fR=_tBase;` +
      `if(_targets.length&&_tBase>=20&&!_src.brunnel){` +
      `let _e=Math.max(.5,_hw-.22),_inL=_inAmb(_px+_nx*_e,_pz+_nz*_e),_inR=_inAmb(_px-_nx*_e,_pz-_nz*_e);` +
      `if(_inL||_inR){_fL=_inL?-1e5:1e6;_fR=_inR?-1e5:1e6}` +
      `}` +
      `let _si=_src.surfaceIndex??0,_conc=_si===${ktObj}.concrete&&!(_src.brunnel>0),_fl=_src.brunnel===-1?-1:0;` +
      `let _lx=_nx*_hw,_lz=_nz*_hw;${xoFn}(_src,${normArr});let _dUv=(${dRun}+_sAbs)/${uvDiv};` +
      `_rRows.push({px:_px,py:_py,pz:_pz,lx:_lx,lz:_lz,n:[...${normArr}],dUv:_dUv,si:_si,conc:_conc,fl:_fl,fL:_fL,fR:_fR,s:_sAbs})` +
      `};` +
      `let _gaps=[];` +
      `for(let _k=0;_k<${nodesVar}.length-1;_k++){` +
      `let _n0=${nodesVar}[_k],_n1=${nodesVar}[_k+1],_s0=_cum[_k],_s1=_cum[_k+1],_sLen=_s1-_s0,_gap=_n0.brunnel>0||_n1.brunnel>0;` +
      (skipAsphaltRouteRoad
        ? `let _replace=!_gap&&!_n0.brunnel&&!_n1.brunnel&&!_n0.isTurnback&&!_n1.isTurnback&&(_n0.surfaceIndex??0)===${ktObj}.asphalt&&(_n1.surfaceIndex??0)===${ktObj}.asphalt;`
        : `let _replace=!1;`) +
      `let _cuts=[_s0];` +
      `if(_replace&&_sLen>.05){let _st=Math.ceil(_sLen/2);for(let _i=1;_i<_st;_i++)_cuts.push(_s0+_i*_sLen/_st)}` +
      `if(!_gap&&!_replace&&_targets.length&&!_n0.isTurnback&&!_n1.isTurnback&&_sLen>.05){` +
      `let _mx=(_n0.p.x+_n1.p.x)*.5,_mz=(_n0.p.z+_n1.p.z)*.5,_pad=_sLen*.5+Math.max(_n0.halfWidth,_n1.halfWidth)+5,_near=!1;` +
      `for(let _tg of _targets)if(_tg.x1+_tg.ap.hw>=_mx-_pad&&_tg.x0-_tg.ap.hw<=_mx+_pad&&_tg.z1+_tg.ap.hw>=_mz-_pad&&_tg.z0-_tg.ap.hw<=_mz+_pad){_near=!0;break}` +
      `if(_near){` +
      `let _sc=new Set([_s0]),_st=Math.max(1,Math.ceil(_sLen/.75)),_pm=_maskAt(_n0,_n1,0),_ps=0;` +
      `for(let _i=1;_i<=_st;_i++){let _u=_i/_st,_nm=_maskAt(_n0,_n1,_u);if(_i<_st)_sc.add(_s0+_sLen*_u);if(_nm!==_pm){let _lo=_ps,_hi=_u;for(let _b=0;_b<5;_b++){let _md=(_lo+_hi)*.5;_maskAt(_n0,_n1,_md)===_pm?(_lo=_md):(_hi=_md)}let _tu=(_lo+_hi)*.5;for(let _v of[_s0+_sLen*_tu-.03,_s0+_sLen*_tu+.03])if(_v>_s0+.015&&_v<_s1-.015)_sc.add(_v)}_pm=_nm;_ps=_u}` +
      `let _fc=[];for(let _v of[..._sc].sort((a,b)=>a-b))if(!_fc.length||_v-_fc[_fc.length-1]>.015)_fc.push(_v);_cuts=_fc` +
      `}}` +
      `for(let _i=0;_i<_cuts.length;_i++){let _c=_cuts[_i],_u=_sLen>1e-5?(_c-_s0)/_sLen:0;_emit(_n0,_n1,_u,_c);` +
      `let _covered=!1;if(_replace){let _mid=_sLen>1e-5?((_c+(_cuts[_i+1]??_s1))*.5-_s0)/_sLen:0;` +
      `_covered=_inAmb(_n0.p.x+(_n1.p.x-_n0.p.x)*_mid,_n0.p.z+(_n1.p.z-_n0.p.z)*_mid,!0)}` +
      `_gaps.push(_gap||_covered)}` +
      `}` +
      `_emit(${nodesVar}[${nodesVar}.length-1],${nodesVar}[${nodesVar}.length-1],0,_cum[_cum.length-1]);` +
      `for(let _fk of['fL','fR']){let _i=0;while(_i<_rRows.length){if(_rRows[_i][_fk]>0){let _j=_i;while(_j+1<_rRows.length&&_rRows[_j+1][_fk]>0)_j++;if(_i>0&&_j<_rRows.length-1&&_rRows[_i-1][_fk]<=-1e4&&_rRows[_j+1][_fk]<=-1e4&&_rRows[_j].s-_rRows[_i].s<1.8){for(let _t=_i;_t<=_j;_t++)_rRows[_t][_fk]=-1e5}_i=_j+1}else _i++}}` +
      `for(let _w of _rRows){` +
      `let _rL=${seFn}(_w.si,{finishLineDist:_w.fL,concrete:_w.conc,flag:_w.fl}),_rR=${seFn}(_w.si,{finishLineDist:_w.fR,concrete:_w.conc,flag:_w.fl});` +
      `${meshVar}.vertex(_w.px+_w.lx,_w.py,_w.pz+_w.lz,{n:_w.n,uv:[1,_w.dUv],..._rL}),${meshVar}.vertex(_w.px-_w.lx,_w.py,_w.pz-_w.lz,{n:_w.n,uv:[0,_w.dUv],..._rR})` +
      `}` +
      `let _hasTri=!1;for(let _k=0;_k<_gaps.length;_k++){if(_gaps[_k])continue;_hasTri=!0;let _t=_k*2;${meshVar}.tri(_t,_t+2,_t+1),${meshVar}.tri(_t+2,_t+3,_t+1)}` +
      `return _hasTri?${meshVar}.finish():null}`,
    applied,
    missed
  );

  // 6c. Uc(), bc()/xc(), Om(), oh(): when skipping ground asphalt route roads, skip route
  //     streetlights, guardrails, and distance markers on ground asphalt segments so they
  //     never sit inside the ambient road due to GPX-vs-OSM differences (bridges, tunnels,
  //     turnbacks, and non-asphalt surfaces still keep theirs).
  if (skipAsphaltRouteRoad) {
    out = applyRule(
      out,
      'mesh.skipAsphaltRouteLights',
      /(function [\w$]+\(\{segments:[\w$]+,gradients:[\w$]+,ox:[\w$]+,oz:[\w$]+,land:[\w$]+\}\)\{let [\w$]+=\{gradients:[\w$]+,land:[\w$]+\},[\w$]+=new [\w$]+\(\{ox:[\w$]+,oz:[\w$]+\}\),[\w$]+=\[\];for\(let [\w$]+ of [\w$]+\)for\(let ([\w$]+) of [\w$]+\([\w$]+\.head,[\w$]+\.tail\)\)\{[\s\S]{0,120}?&&)([\w$]+\.has\(\2\.surfaceIndex\?\?0\))\)/,
      '$1(($2.surfaceIndex??0)!==0&&$3))',
      applied,
      missed
    );
    out = applyRule(
      out,
      'mesh.skipAsphaltRouteGuardrails',
      /(function [\w$]+\(([\w$]+),[\w$]+\)\{let [\w$]+=\[\];for\(let [\w$]+ of \2\)\{let [\w$]+=\{\[-1\]:null,1:null\};for\(let ([\w$]+) of [\w$]+\([\w$]+\.head,[\w$]+\.tail\)\)\{let [\w$]+=!\3\.brunnel&&!\3\.dam&&!\3\.isTurnback&&)([\w$]+\.has\(\3\.surfaceIndex\?\?0\))(,[\s\S]{0,450}?function [\w$]+\([\w$]+,[\w$]+,[\w$]+\)\{let [\w$]+=[\w$]+,[\w$]+=0;for\(;[\w$]+<[\w$]+;\)\{let ([\w$]+)=[\w$]+\([\w$]+,-1\);if\(!\(\6&&!\6\.brunnel&&)([\w$]+\.has\(\6\.surfaceIndex\?\?0\))(&&)/,
      '$1(($3.surfaceIndex??0)!==0&&$4)$5(($6.surfaceIndex??0)!==0&&$7)$8',
      applied,
      missed
    );
    out = applyRule(
      out,
      'mesh.skipAsphaltRouteDistanceMarkers',
      /(function [\w$]+\(([\w$]+),[\w$]+\)\{let ([\w$]+)=\2\.roads\?\.\[0\];if\(!\3\?\.pathA\)return\[\];[\s\S]{0,220}?let [\w$]+=[^,]+,([\w$]+)=[\w$]+\.roadNode,([\w$]+)=[\w$]+\(\4,1\);if\()(\5)(\)\{)/,
      '$1$6&&($4.brunnel||$4.isTurnback||($4.surfaceIndex??0)!==0)$7',
      applied,
      missed
    );
    out = applyRule(
      out,
      'mesh.skipAsphaltRouteCountdownMarkers',
      /(function [\w$]+\(([\w$]+),([\w$]+)\)\{\3=Math\.min\(Math\.max\(\3,0\),\2\.length\);let [\w$]+=([\w$]+)\(\2\.nodes,[`'"]d[`'"],\3\)[\s\S]{0,900}?)(function ([\w$]+)\(([\w$]+),([\w$]+)\)\{let ([\w$]+)=\7\.length-\8;return \9>([\w$]+)\?([\w$]+)\(\7,\9\):\[\]\})/,
      '$1function $6($7,$8){let $9=$7.length-$8;if(!($9>$10))return[];let _nd=$4($7.nodes,`d`,$9);return(!_nd||_nd.brunnel||_nd.isTurnback||(_nd.surfaceIndex??0)!==0)?$11($7,$9):[]}',
      applied,
      missed
    );
  }

  // 7. nl(): suppress lollipop rounded caps at junctions (noStartCap / noEndCap).
  out = applyRule(
    out,
    'mesh.suppressJunctionCaps',
    /function ([\w$]+)\(([\w$]+),([\w$]+),([\w$]+)\)\{let ([\w$]+)=\3\.length,([\w$]+)=\2\.halfSize-2,([\w$]+)=Math\.abs\(\3\[0\]\.x-\2\.worldX\)>\6\|\|Math\.abs\(\3\[0\]\.z-\2\.worldZ\)>\6,([\w$]+)=Math\.abs\(\3\[\5-1\]\.x-\2\.worldX\)>\6\|\|Math\.abs\(\3\[\5-1\]\.z-\2\.worldZ\)>\6,/,
    'function $1($2,$3,$4,_o={}){let $5=$3.length,$6=$2.halfSize-2,$7=Boolean(_o.noStartCap)||Math.abs($3[0].x-$2.worldX)>$6||Math.abs($3[0].z-$2.worldZ)>$6,$8=Boolean(_o.noEndCap)||Math.abs($3[$5-1].x-$2.worldX)>$6||Math.abs($3[$5-1].z-$2.worldZ)>$6,',
    applied,
    missed
  );

  // 8. rl(): enable lane markings on paved roads (surface 0/1/6, non-service/living_street, width >= 4.4m),
  //    pass junction cap flags, _self reference, & route contact frames into nl()/tl(), and lower min-length from hw*2 to 2m.
  out = applyRule(
    out,
    'mesh.enableMarkingsAndJunctions',
    /function ([\w$]+)\(([\w$]+),([\w$]+),\{hw:([\w$]+),surfaceIndex:([\w$]+)\}\)\{let ([\w$]+)=0;for\(let ([\w$]+)=1;\7<\3\.length;\7\+\+\)\{let \4=\3\[\7\]\.x-\3\[\7-1\]\.x,\5=\3\[\7\]\.z-\3\[\7-1\]\.z;\6\+=Math\.sqrt\(\4\*\4\+\5\*\5\)\}if\(\6<\4\*2\)return null;let\{extPoints:([\w$]+),hwArray:([\w$]+)\}=([\w$]+)\(\2,\3,\4\),\{mesh:([\w$]+),left:([\w$]+),right:([\w$]+)\}=([\w$]+)\(\2,\8,\{hw:\9,surface:([\w$]+)\(\5\)\}\);return\{road:\11\.finish\(\),skirt:([\w$]+)\(\{left:\12,right:\13\},\11\)\.finish\(\)\}\}/,
    (_, rlFn, ctx, pts, hw, surfIdx, lenVar, _k, extPts, hwArr, nlFn, mesh, left, right, tlFn, seFn, ilFn) =>
      `function ${rlFn}(${ctx},${pts},_p){let ${hw}=_p.hw,${surfIdx}=_p.surfaceIndex,${lenVar}=0;` +
      `for(let _k=1;_k<${pts}.length;_k++){let _dx=${pts}[_k].x-${pts}[_k-1].x,_dz=${pts}[_k].z-${pts}[_k-1].z;${lenVar}+=Math.hypot(_dx,_dz)}` +
      `if(${lenVar}<Math.min(${hw},2))return null;` +
      `let _op=_p.points,_p0=_op[0],_p1=_op[_op.length-1];` +
      `let _atS=Math.hypot(${pts}[0].x-_p0.x,${pts}[0].z-_p0.z)<.5,_atE=Math.hypot(${pts}[${pts}.length-1].x-_p1.x,${pts}[${pts}.length-1].z-_p1.z)<.5;` +
      `let _noS=Boolean(_atS&&_p.jStart),_noE=Boolean(_atE&&_p.jEnd);` +
      `let _rs=_atS?_p.routeStart:null,_re=_atE?_p.routeEnd:null;` +
      `let _isPaved=${surfIdx}===0||${surfIdx}===1||${surfIdx}===6,_rc=_p.roadClass;` +
      `let _fld=_isPaved&&_rc!==\`service\`&&_rc!==\`living_street\`&&${hw}*2>=4.4?1e6:-1e3;` +
      `let{extPoints:${extPts},hwArray:${hwArr}}=${nlFn}(${ctx},${pts},${hw},{noStartCap:_noS,noEndCap:_noE}),` +
      `{mesh:${mesh},left:${left},right:${right}}=${tlFn}(${ctx},${extPts},{hw:${hwArr},surface:${seFn}(${surfIdx},{finishLineDist:_fld}),routeStart:_rs,routeEnd:_re,finishLineDist:_fld,_self:_p});` +
      `return{road:${mesh}.finish(),skirt:${ilFn}({left:${left},right:${right}},${mesh}).finish()}}`,
    applied,
    missed
  );

  return { code: out, applied, missed };
}

function patchRoadShaderChunk(src, _options = {}) {
  const applied = [];
  const missed = [];
  let out = src;

  out = applyRule(
    out,
    'shader.junctionEdgeLineMask',
    /if \(vFinishLineDist > -1\.5 && abs\(vFinishLineDist\) < 2\.0\) \{/,
    'if (vFinishLineDist > -1.5 && abs(vFinishLineDist) < 2.0 && finishAA < 50.0) {',
    applied,
    missed
  );

  out = applyRule(
    out,
    'shader.terrainCornerSidewalk',
    /if \(urban > SIDEWALK_URBAN_MIN && roadProx > 0\.0 && roadProx < SIDEWALK_WIDTH && surfaceIndex < 2\.5\) \{\s*\/\/ The concrete scan laid along the road, as the deck is; its map averages 0\.6\s*let slab = sampA\(concreteMap, vec2<f32>\(roadProx, routeDist\) \/ 6\.0, 6\.0, g\)\.r \/ 0\.6;([\s\S]*?)smoothstep\(0\.14, 0\.24, roadProx\)\);/,
    (_, mid) =>
      'if (urban > SIDEWALK_URBAN_MIN && roadProx != 0.0 && roadProx > -2.5 && roadProx < SIDEWALK_WIDTH && surfaceIndex < 2.5) {\n' +
      '        let swProx = select(roadProx, 0.24, roadProx <= 0.0);\n' +
      '        // The concrete scan laid along the road, as the deck is; its map averages 0.6\n' +
      '        let slab = sampA(concreteMap, vec2<f32>(swProx, routeDist) / 6.0, 6.0, g).r / 0.6;' +
      mid +
      'smoothstep(0.14, 0.24, swProx));',
    applied,
    missed
  );

  return { code: out, applied, missed };
}

function patchBiketerraChunk(src, url, options = {}) {
  if (!src || typeof src !== 'string') return null;
  const opts = {
    skipAsphaltRouteRoad: options && options.skipAsphaltRouteRoad !== undefined
      ? Boolean(options.skipAsphaltRouteRoad)
      : DEFAULT_SKIP_ASPHALT_ROUTE_ROAD,
  };

  if (
    src.includes('getRoadsForTile') &&
    src.includes('ambientRoadPolylines') &&
    src.includes('ambientSkirt')
  ) {
    return patchMeshBuilderChunk(src, opts);
  }

  if (
    src.includes('ambientRoadPolylines') &&
    src.includes('roadProximity') &&
    src.includes('ambientRoadWeight') &&
    !src.includes('getRoadsForTile')
  ) {
    return patchTilePrepChunk(src, opts);
  }

  if (
    src.includes('fn edgeLine') &&
    src.includes('vFinishLineDist > -1.5')
  ) {
    return patchRoadShaderChunk(src, opts);
  }

  return null;
}

module.exports = { patchBiketerraChunk };
