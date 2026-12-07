import {createHash} from 'node:crypto';
import {fixedSub} from './adapters.js';

export const RULE_FIELDS = ['asset','threshold','operator','window_start','window_end','timezone','settlement_source','sampling_mode','sampling_method','void_policy','tie_policy'];

const canon = value => String(value ?? '').trim();
export function normalizeRule(rule) {
  const normalized = {};
  for (const field of RULE_FIELDS) {
    const value = canon(rule[field]);
    if (!value) throw new Error(`missing rule field: ${field}`);
    normalized[field] = value;
  }
  if (!['>','>=','<','<=','='].includes(normalized.operator)) throw new Error('unsupported operator');
  if (!['close_at_expiry','touch_during_window'].includes(normalized.sampling_mode)) throw new Error('unsupported sampling mode');
  normalized.asset = normalized.asset.toUpperCase(); normalized.timezone = normalized.timezone.toUpperCase();
  const threshold = Number(normalized.threshold);
  const start = new Date(normalized.window_start); const end = new Date(normalized.window_end);
  if (!Number.isFinite(threshold)) throw new Error('invalid threshold');
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start >= end) throw new Error('invalid observation window');
  normalized.threshold = threshold.toFixed(2);
  normalized.window_start = start.toISOString(); normalized.window_end = end.toISOString();
  return normalized;
}

export function canonicalRule(normalized) {
  return JSON.stringify(Object.fromEntries(RULE_FIELDS.map(field => [field,normalized[field]])));
}
export const ruleSha256 = normalized => createHash('sha256').update(canonicalRule(normalized)).digest('hex');

export function evaluateTapeoutCases(caseFile, evidence) {
  return caseFile.cases.map(item => evaluateTapeoutCase(item,evidence));
}

export function evaluateTapeoutCase(item, evidence) {
  let left; let right;
  try { left = normalizeRule(item.left_rule); right = normalizeRule(item.right_rule); }
  catch (error) { return {...item,status:'未能核验',comparable:false,spread_cents:null,error:error.message}; }
  const differences = RULE_FIELDS.filter(field => left[field] !== right[field]);
  const encoding = evidence?.verification?.encoding;
  const truth = evidence?.verification?.truth_table;
  if (!evidence?.verification?.xor_verified || !encoding || !Array.isArray(truth)) {
    return {...item,left_normalized:left,right_normalized:right,left_sha256:ruleSha256(left),right_sha256:ruleSha256(right),local_differences:differences,status:'未能核验',comparable:false,spread_cents:null,tapeout:{status:'未能核验',reason:'缺少可解码的 TapeOut XOR 证据'}};
  }
  const leftBit = encoding[left.sampling_mode]; const rightBit = encoding[right.sampling_mode];
  if (![0,1].includes(leftBit) || ![0,1].includes(rightBit)) {
    return {...item,status:'未能核验',comparable:false,spread_cents:null,tapeout:{status:'未能核验',reason:'取样模式无法编码'}};
  }
  const inputByte = `0x0${leftBit | (rightBit << 1)}`;
  const call = truth.find(row => row.input === inputByte);
  if (!call || !/^0x0[01]$/.test(call.output)) {
    return {...item,status:'未能核验',comparable:false,spread_cents:null,tapeout:{status:'未能核验',reason:'返回值缺失或不可解码',input:inputByte}};
  }
  const samplingModesMatch = call.output === '0x00';
  const allLocalFieldsMatch = differences.length === 0;
  const comparable = samplingModesMatch && allLocalFieldsMatch;
  return {
    ...item,left_normalized:left,right_normalized:right,left_sha256:ruleSha256(left),right_sha256:ruleSha256(right),local_differences:differences,
    status:comparable?'已核验可比':'已核验不可比',comparable,
    spread_cents:comparable?(Number(fixedSub(item.right_quote,item.left_quote))*100).toFixed(2):null,
    tapeout:{status:'已核验',scope:'仅核验结算取样模式是否相同',input:inputByte,output:call.output,raw_return:call.raw_return,sampling_modes_match:samplingModesMatch,processor:evidence.tapeout.processor,circuit_id:evidence.tapeout.circuit_id,block_number:evidence.network.block_number,block_hash:evidence.network.block_hash,proof_id:null}
  };
}
