import {createHash} from 'node:crypto';

const RPC_URL = process.env.XLAYER_RPC_URL || 'https://rpc.xlayer.tech';
const BLOCK_TAG = process.env.XLAYER_BLOCK_TAG || 'latest';
const CHAIN_ID = 196;
const FACTORY = '0x1f09daefa827f02cbb40967cc91b259763760761';
const PROCESSOR = '0x839bdD6fa7A66416A609A735e11DE5411B98574e';
const CIRCUIT_ID = 1n;

let rpcId = 0;
async function rpc(method, params) {
  const response = await fetch(RPC_URL, {
    method: 'POST', headers: {'content-type':'application/json'},
    body: JSON.stringify({jsonrpc:'2.0', id:++rpcId, method, params}),
    signal: AbortSignal.timeout(12_000)
  });
  if (!response.ok) throw new Error(`RPC HTTP ${response.status}`);
  const body = await response.json();
  if (body.error) throw new Error(`RPC ${body.error.code}: ${body.error.message}`);
  return body.result;
}

const word = value => BigInt(value).toString(16).padStart(64, '0');
const call = (to, data, block) => rpc('eth_call', [{to, data}, block]);
const bytesCallData = (selector, id, byteHex) => `${selector}${word(id)}${word(64)}${word(byteHex.length / 2)}${byteHex.padEnd(64, '0')}`;
function decodeBytes(result) {
  const hex = result.slice(2); const offset = Number.parseInt(hex.slice(0,64),16) * 2;
  const length = Number.parseInt(hex.slice(offset,offset+64),16);
  return `0x${hex.slice(offset+64, offset+64+length*2)}`;
}
function decodeString(result) { return Buffer.from(decodeBytes(result).slice(2), 'hex').toString('utf8'); }
function decodeCircuitInfo(result) {
  const hex = result.slice(2); return ['nIn','nOut','nState','gateCount'].reduce((out,key,index) => {
    out[key] = Number.parseInt(hex.slice(index*64,(index+1)*64),16); return out;
  }, {});
}
const sha256Hex = hex => createHash('sha256').update(Buffer.from(hex.slice(2),'hex')).digest('hex');

async function main() {
  const chainHex = await rpc('eth_chainId', []); const chainId = Number.parseInt(chainHex,16);
  if (chainId !== CHAIN_ID) throw new Error(`Unexpected chainId ${chainId}`);
  const blockNumber = BLOCK_TAG === 'latest' ? await rpc('eth_blockNumber', []) : BLOCK_TAG;
  const block = await rpc('eth_getBlockByNumber', [blockNumber, false]);
  const [factoryCode, processorCode, cpuAt0Raw, nameRaw, infoRaw, netlistRaw] = await Promise.all([
    rpc('eth_getCode',[FACTORY,blockNumber]), rpc('eth_getCode',[PROCESSOR,blockNumber]),
    call(FACTORY,`0x4bc7cbbd${word(0)}`,blockNumber), call(PROCESSOR,'0x06fdde03',blockNumber),
    call(PROCESSOR,`0x084d60f1${word(CIRCUIT_ID)}`,blockNumber), call(PROCESSOR,`0x3fc4be56${word(CIRCUIT_ID)}`,blockNumber)
  ]);
  const truthTable = [];
  for (const input of ['00','01','02','03']) {
    const raw = await call(PROCESSOR,bytesCallData('0x934d06ea',CIRCUIT_ID,input),blockNumber);
    truthTable.push({input:`0x${input}`, output:decodeBytes(raw), raw_return:raw});
  }
  const cpuAt0 = `0x${cpuAt0Raw.slice(-40)}`;
  const netlist = decodeBytes(netlistRaw); const info = decodeCircuitInfo(infoRaw);
  const xorOutputs = truthTable.map(row => Number.parseInt(row.output.slice(2) || '0',16) & 1);
  const xorVerified = JSON.stringify(xorOutputs) === JSON.stringify([0,1,1,0]);
  const evidence = {
    schema_version:'1.0.0', captured_at:new Date().toISOString(), rpc_url:RPC_URL,
    network:{name:'X Layer mainnet',chain_id:chainId,block_number:Number.parseInt(blockNumber,16),block_tag:blockNumber,block_hash:block.hash,block_timestamp:new Date(Number.parseInt(block.timestamp,16)*1000).toISOString()},
    tapeout:{factory:FACTORY, factory_cpu_at_0:cpuAt0, processor:PROCESSOR, processor_name:decodeString(nameRaw), circuit_id:Number(CIRCUIT_ID), abi:'eval(uint256,bytes) view returns (bytes)',selector:'0x934d06ea',circuit_info:info,netlist_sha256:sha256Hex(netlist),netlist_bytes:(netlist.length-2)/2,processor_code_sha256:sha256Hex(processorCode),factory_code_sha256:sha256Hex(factoryCode)},
    verification:{scope:'sampling_mode_equality_only',encoding:{close_at_expiry:0,touch_during_window:1},truth_table:truthTable,xor_verified:xorVerified,interpretation:'XOR output 0 means sampling modes match; output 1 means they differ.'},
    safety:{read_only:true,methods:['eth_chainId','eth_blockNumber','eth_getBlockByNumber','eth_getCode','eth_call'],transaction_sent:false,wallet_used:false,proof_id:null,proof_id_note:'eth_call is a read-only circuit execution and does not create a Proof ID.'},
    command:`XLAYER_BLOCK_TAG=${blockNumber} node scripts/verify-tapeout.mjs`
  };
  if (cpuAt0.toLowerCase() !== PROCESSOR.toLowerCase()) throw new Error(`factory cpuAt(0) mismatch: ${cpuAt0}`);
  if (info.nIn !== 2 || info.nOut !== 1 || info.nState !== 0 || !xorVerified) throw new Error('Circuit #1 does not match the expected stateless 2-input XOR truth table');
  console.log(JSON.stringify(evidence,null,2));
}

main().catch(error => { console.error(JSON.stringify({status:'unverified',error:error.message},null,2)); process.exitCode=1; });
