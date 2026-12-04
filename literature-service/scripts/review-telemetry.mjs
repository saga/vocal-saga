function parsePayload(raw){if(raw&&typeof raw==="object"&&!Array.isArray(raw))return raw;try{return JSON.parse(raw||"{}")||{}}catch{return {}}}
function addSet(set,values){if(Array.isArray(values))for(const v of values)if(typeof v==="string"&&v)set.add(v)}
export function summarizeReviewEvents(events,redact=v=>String(v??"")){
 const types=new Set(["review.audit.input","review.audit.output","review.audit.failed","review.audit.retry-input","review.audit.retry-output","review.audit.retry-failed"]);
 const selected=events.filter(e=>types.has(e.event_type)), groups=new Map(), all=[];
 for(const e of selected){
  const p=parsePayload(e.payload_json), a=p.audit&&typeof p.audit==="object"?p.audit:{}, input=a.input&&typeof a.input==="object"?a.input:{}, response=a.response&&typeof a.response==="object"?a.response:{};
  const segments=Array.isArray(input.segments)?input.segments:[], translations=response.translations&&typeof response.translations==="object"?Object.keys(response.translations):[];
  const reviewed=Array.isArray(response.reviewedIds)&&response.reviewedIds.length?response.reviewedIds:translations, missing=Array.isArray(response.missingIds)?response.missingIds:[];
  all.push({runId:e.run_id,eventType:e.event_type,createdAt:e.created_at,stage:p.stage||null,requestId:p.requestId||null,parentRequestId:p.parentRequestId||null,responseShape:p.responseShape||null,durationMs:Number.isFinite(Number(p.durationMs))?Number(p.durationMs):null,inputSegmentCount:segments.length||null,returnedTranslationCount:translations.length||null,reviewedIdCount:reviewed.length||null,missingIdCount:missing.length||(Number.isFinite(Number(p.missingIdCount))?Number(p.missingIdCount):null),findingCount:Array.isArray(response.findings)?response.findings.length:null,error:["review.audit.failed","review.audit.retry-failed"].includes(e.event_type)?redact(p.error||"").slice(0,500)||null:null});
  const key=String(e.run_id||"unknown")+"/"+String(p.stage||"unknown");
  if(!groups.has(key))groups.set(key,{inputCalls:0,outputCalls:0,failedCalls:0,retryFailedCalls:0,retryCalls:0,retryInputSegments:0,initialOutputCalls:0,retryOutputCalls:0,initialFailedCalls:0,returnedTranslations:0,missingIdObservations:0,findings:0,sourceChars:0,modelDurationMs:0,failedDurationMs:0,durationObservations:0,requestedIds:new Set(),reviewedIds:new Set()});
  const g=groups.get(key);
  if(e.event_type==="review.audit.input"){g.inputCalls++;g.sourceChars+=Math.max(0,Number(p.sourceChars||0));addSet(g.requestedIds,segments.map(s=>s?.id).filter(Boolean))}
  else if(e.event_type==="review.audit.retry-input"){g.retryCalls++;g.retryInputSegments+=segments.length}
  else if(e.event_type==="review.audit.output"||e.event_type==="review.audit.retry-output"){g.outputCalls++;if(e.event_type==="review.audit.output")g.initialOutputCalls++;else g.retryOutputCalls++;g.returnedTranslations+=translations.length;addSet(g.reviewedIds,reviewed);g.missingIdObservations+=missing.length;g.findings+=Array.isArray(response.findings)?response.findings.length:0;g.modelDurationMs+=Math.max(0,Number(p.durationMs||0));g.durationObservations++}
  else if(e.event_type==="review.audit.failed"||e.event_type==="review.audit.retry-failed"){g.failedCalls++;g.failedDurationMs+=Math.max(0,Number(p.durationMs||0));g.durationObservations++;if(e.event_type==="review.audit.retry-failed")g.retryFailedCalls++;else g.initialFailedCalls++}
 }
 const byRunStage={};
 for(const [key,g] of groups){const requested=g.requestedIds.size,reviewed=[...g.reviewedIds].filter(id=>g.requestedIds.has(id)).length;byRunStage[key]={inputCalls:g.inputCalls,outputCalls:g.outputCalls,failedCalls:g.failedCalls,retryFailedCalls:g.retryFailedCalls,retryCalls:g.retryCalls,retryInputSegments:g.retryInputSegments,unmatchedInitialInputs:Math.max(0,g.inputCalls-g.initialOutputCalls-g.initialFailedCalls),unmatchedRetryInputs:Math.max(0,g.retryCalls-g.retryOutputCalls-g.retryFailedCalls),requestedSegments:requested,reviewedSegments:reviewed,coverageRate:requested?Number((reviewed/requested).toFixed(4)):null,returnedTranslations:g.returnedTranslations,missingIdObservations:g.missingIdObservations,findings:g.findings,sourceChars:g.sourceChars,modelDurationMs:g.modelDurationMs,failedDurationMs:g.failedDurationMs,durationObservations:g.durationObservations}}
 const retained=all.slice(-160);
 return {eventCount:selected.length,retainedEventCount:retained.length,aggregationScope:"all_matching_events",byRunStage,events:retained}
}
function detail(e,p){const n=k=>Number.isFinite(Number(p[k]))?Number(p[k]):null;return{runId:e.run_id||null,eventType:e.event_type,createdAt:e.created_at||null,stage:p.stage||null,task:p.task||null,requestId:p.requestId||null,parentRequestId:p.parentRequestId||null,provider:p.provider||null,model:p.model||null,durationMs:n("durationMs"),sourceChars:n("sourceChars"),requestedSegments:n("requestedSegments"),returnedSegments:n("returnedSegments"),missingCount:n("missingCount"),userPromptChars:n("userPromptChars"),systemPromptChars:n("systemPromptChars"),translationBriefChars:n("translationBriefChars"),totalInputTokens:Number.isFinite(Number(p.totalInputTokens??p.inputTokens))?Number(p.totalInputTokens??p.inputTokens):null,outputTokens:n("outputTokens"),totalTokens:n("totalTokens")}}
export function summarizeModelTelemetry(events){
 const types=new Set(["model.usage","batch.prompt.ready","batch.model.response","model.call.failed"]),selected=events.filter(e=>types.has(e.event_type)),groups=new Map(),all=[];
 for(const e of selected){const p=parsePayload(e.payload_json);all.push(detail(e,p));const key=[e.run_id||"unknown",p.stage||"unknown",p.task||"translation",p.provider||"unknown",p.model||"unknown"].join("/");
  if(!groups.has(key))groups.set(key,{promptEvents:0,responseEvents:0,usageEvents:0,failedCalls:0,sourceChars:0,userPromptChars:0,systemPromptChars:0,translationBriefChars:0,responseDurationMs:0,failedDurationMs:0,inputTokens:0,outputTokens:0,totalTokens:0,cacheReadTokens:0,cacheCreationTokens:0});
  const g=groups.get(key);if(e.event_type==="batch.prompt.ready"){g.promptEvents++;g.sourceChars+=Math.max(0,Number(p.sourceChars||0));g.userPromptChars+=Math.max(0,Number(p.userPromptChars||0));g.systemPromptChars+=Math.max(0,Number(p.systemPromptChars||0));g.translationBriefChars+=Math.max(0,Number(p.translationBriefChars||0))}
  else if(e.event_type==="batch.model.response"){g.responseEvents++;g.responseDurationMs+=Math.max(0,Number(p.durationMs||0))}
  else if(e.event_type==="model.call.failed"){g.failedCalls++;g.failedDurationMs+=Math.max(0,Number(p.durationMs||0))}
  else{g.usageEvents++;g.inputTokens+=Math.max(0,Number(p.totalInputTokens??p.inputTokens??0));g.outputTokens+=Math.max(0,Number(p.outputTokens||0));g.totalTokens+=Math.max(0,Number(p.totalTokens||0));g.cacheReadTokens+=Math.max(0,Number(p.cacheReadTokens||0));g.cacheCreationTokens+=Math.max(0,Number(p.cacheCreationTokens||0))}
 }
 const summaries=Object.fromEntries(groups);
 for(const group of Object.values(summaries))group.unmatchedPromptEvents=Math.max(0,group.promptEvents-group.responseEvents-group.failedCalls);
 return{eventCount:selected.length,retainedEventCount:Math.min(all.length,200),aggregationScope:"all_matching_events",byRunStage:summaries,events:all.slice(-200)}
}
