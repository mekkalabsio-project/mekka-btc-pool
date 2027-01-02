import { spawn, execFileSync, ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';

import * as bitcoinjs from 'bitcoinjs-lib';
import { BehaviorSubject, firstValueFrom } from 'rxjs';

import { MiningJob } from '../src/models/MiningJob';
import { IBlockTemplate } from '../src/models/bitcoin-rpc/IBlockTemplate';
import { StratumV1JobsService } from '../src/services/stratum-v1-jobs.service';
import { validateCoinbaseTagConfig } from '../src/utils/coinbase-verse.utils';
import { patchCoinbasePrefixVarint } from '../src/utils/coinbase-prefix.utils';

const enabled = process.env.RUN_VERSE_REGTEST === 'true';
const describeRegtest = enabled ? describe : describe.skip;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

describeRegtest('block verse on an isolated Bitcoin Core regtest node', () => {
  let daemon: ChildProcess;
  let dir: string;
  let port: number;
  const bin = process.env.BITCOIN_BIN_DIR ?? '/usr/local/bin';
  const en1 = '01020304';
  const en2 = '05060708090a0b0c';

  function cli(...args: string[]): string {
    return execFileSync(
      path.join(bin, 'bitcoin-cli'),
      [
        '-regtest',
        '-datadir=' + dir,
        '-rpcconnect=127.0.0.1',
        '-rpcport=' + port,
        '-rpcuser=verse-regtest',
        '-rpcpassword=verse-regtest',
        ...args,
      ],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: 10 * 1024 * 1024,
      },
    ).trim();
  }

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verse-regtest-'));
    port = await freePort();
    daemon = spawn(
      path.join(bin, 'bitcoind'),
      [
        '-regtest',
        '-datadir=' + dir,
        '-server=1',
        '-listen=0',
        '-connect=0',
        '-dnsseed=0',
        '-fixedseeds=0',
        '-discover=0',
        '-disablewallet=1',
        '-rpcbind=127.0.0.1',
        '-rpcallowip=127.0.0.1',
        '-rpcport=' + port,
        '-rpcuser=verse-regtest',
        '-rpcpassword=verse-regtest',
      ],
      { stdio: 'ignore' },
    );
    for (let i = 0; i < 100; i++) {
      try {
        const info = JSON.parse(cli('getblockchaininfo'));
        if (info.chain !== 'regtest') throw new Error('Expected regtest');
        return;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    throw new Error('Local regtest node did not start');
  });

  afterAll(async () => {
    delete process.env.POOL_TAG;
    delete process.env.STRATUM_V2_PORTS;
    delete process.env.PPLNS_STRATUM_V2_PORTS;
    delete process.env.COINBASE_VERSE;
    delete process.env.COINBASE_VERSES;
    if (daemon != null && daemon.exitCode == null) {
      const exited = new Promise((resolve) => daemon.once('exit', resolve));
      try {
        cli('stop');
      } catch {
        daemon.kill('SIGTERM');
      }
      await Promise.race([
        exited,
        new Promise((resolve) => setTimeout(resolve, 3000)),
      ]);
      if (daemon.exitCode == null) daemon.kill('SIGKILL');
    }
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  async function mine(mode: 'solo' | 'pplns', expected: string, sv2 = false) {
    if (JSON.parse(cli('getblockchaininfo')).chain !== 'regtest') {
      throw new Error('Refusing to mine outside regtest');
    }
    const template: IBlockTemplate = JSON.parse(
      cli(
        'getblocktemplate',
        JSON.stringify({
          mode: 'template',
          rules: ['segwit'],
        }),
      ),
    );
    const input = {
      ...template,
      payoutMode: mode,
      jobType: 'full',
      forceCleanJobs: true,
    } as IBlockTemplate;
    const source = new BehaviorSubject(input);
    const jobs = new StratumV1JobsService({
      newBlockTemplate$: source.asObservable(),
      miningInfo: { blocks: template.height - 1 },
    } as any);
    const jobTemplate = await firstValueFrom(jobs.newMiningJob$);
    const addresses = [1, 2].map(
      (n) =>
        bitcoinjs.payments.p2wpkh({
          hash: Buffer.alloc(20, n),
          network: bitcoinjs.networks.regtest,
        }).address!,
    );
    const payouts =
      mode === 'solo'
        ? [{ address: addresses[0], percent: 100 }]
        : [
            { address: addresses[0], percent: 60 },
            { address: addresses[1], percent: 40 },
          ];
    const job = new MiningJob(
      bitcoinjs.networks.regtest,
      String(template.height),
      payouts,
      jobTemplate,
    );

    let block = job.copyAndUpdateBlock(
      jobTemplate,
      0,
      0,
      en1,
      en2,
      Math.max(
        template.mintime,
        template.curtime,
        Math.floor(Date.now() / 1000),
      ),
    );
    if (sv2) {
      // Rebuild the extended Stratum V2 coinbase from the bytes sent to miners.
      const prefix = patchCoinbasePrefixVarint(
        job.getCoinbasePrefixBuffer(),
        14,
      );
      const tx = bitcoinjs.Transaction.fromBuffer(
        Buffer.concat([
          prefix,
          Buffer.from(en1 + en2 + '0d0e', 'hex'),
          job.getCoinbaseSuffixBuffer(),
        ]),
      );
      tx.ins[0].witness = [Buffer.alloc(32)];
      block.transactions[0] = tx;
      block.merkleRoot = MiningJob.calculateMerkleRootFromCoinbaseHash(
        tx.getHash(false),
        jobTemplate.merkle_branch.map((branch) => Buffer.from(branch, 'hex')),
      );
    }

    const bits = block.bits >>> 0;
    const exponent = bits >>> 24;
    const target = BigInt(bits & 0x007fffff) << BigInt(8 * (exponent - 3));
    let found = false;
    for (let nonce = 0; nonce < 1000000; nonce++) {
      block.nonce = nonce;
      const header = block.toBuffer(false).subarray(0, 80);
      const hash = bitcoinjs.crypto.hash256(header);
      const value = BigInt('0x' + Buffer.from(hash).reverse().toString('hex'));
      if (value <= target) {
        found = true;
        break;
      }
    }
    expect(found).toBe(true);
    const submit = cli('submitblock', block.toHex(false));
    expect(submit).toBe('');
    const hash = block.getId();
    expect(cli('getbestblockhash')).toBe(hash);
    const decoded = JSON.parse(cli('getblock', hash, '2'));
    const inputTx = decoded.tx[0].vin[0];
    const hex: string = inputTx.coinbase;
    const script = Buffer.from(hex, 'hex');
    const extranonceBytes = sv2 ? 14 : 12;
    const heightBytes =
      template.height <= 16
        ? 1
        : 1 + bitcoinjs.script.number.encode(template.height).length;
    const text = script
      .subarray(heightBytes, script.length - extranonceBytes)
      .toString('ascii');
    expect(decoded.height).toBe(template.height);
    expect(decoded.confirmations).toBeGreaterThanOrEqual(1);
    expect(text).toBe(expected);
    expect(script.length).toBeLessThanOrEqual(100);

    return {
      mode,
      protocol: sv2 ? 'SV2 extended' : 'SV1',
      height: decoded.height,
      blockHash: hash,
      payoutTxid: decoded.tx[0].txid,
      scriptSigHex: hex,
      scriptSigAsm: inputTx.scriptSig?.asm,
      heightBytes,
      extranonceBytes,
      text,
      textBytes: Buffer.byteLength(text),
      textBudget: 100 - heightBytes - extranonceBytes,
      scriptSigBytes: script.length,
      limit: 100,
    };
  }

  it('submits accepted blocks for combined tags, skipped verses, and tag-only blocks', async () => {
    for (const k of [
      'POOL_TAG',
      'COINBASE_VERSE',
      'COINBASE_VERSES',
      'STRATUM_V2_PORTS',
      'PPLNS_STRATUM_V2_PORTS',
    ]) {
      delete process.env[k];
    }
    const poolTag = '/MekkaHash/';
    const exact84 =
      'Psalm 119:105 Your word is a lamp to my feet and a light to my path. BSB';
    const tooLong85 =
      '2 Kings 6:16 those who are with us are more than those who are with them.';
    const short = 'Joel 2:13 return to the LORD your God.';
    const exact82 = 'A short test verse extended to the SV2 limit';
    const paddingTo = (text: string, total: number) => {
      const missing = total - Buffer.byteLength(poolTag + ' ' + text, 'utf8');
      return text + ' ' + 'x'.repeat(missing - 1);
    };
    const sv2Exact = paddingTo(exact82, 82);
    const results: any[] = [];
    const errors = jest.spyOn(console, 'error');
    const logs = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    errors.mockImplementation(() => undefined);

    try {
      expect(Buffer.byteLength(poolTag + ' ' + exact84)).toBe(84);
      expect(Buffer.byteLength(poolTag + ' ' + tooLong85)).toBe(85);
      results.push(await mine('solo', 'Public-Pool'));

      process.env.POOL_TAG = poolTag;
      process.env.COINBASE_VERSES = JSON.stringify([exact84, tooLong85, short]);
      validateCoinbaseTagConfig();
      const startupErrors = errors.mock.calls.map((c) => c.join(' '));
      expect(startupErrors.some((e) => e.includes(tooLong85))).toBe(true);

      const active = [poolTag + ' ' + exact84, poolTag + ' ' + short];
      for (let i = 0; i < 4; i++) {
        const height = Number(cli('getblockcount')) + 1;
        results.push(
          await mine(
            i % 2 === 0 ? 'solo' : 'pplns',
            active[height % active.length],
          ),
        );
      }
      expect(new Set(results.slice(1, 5).map((r) => r.text))).toEqual(
        new Set(active),
      );

      process.env.STRATUM_V2_PORTS = '3336';
      process.env.COINBASE_VERSES = JSON.stringify([
        sv2Exact,
        exact84,
        tooLong85,
        short,
      ]);
      validateCoinbaseTagConfig();
      const sv2Active = [poolTag + ' ' + sv2Exact, poolTag + ' ' + short];
      for (let i = 0; i < 2; i++) {
        const height = Number(cli('getblockcount')) + 1;
        results.push(
          await mine('pplns', sv2Active[height % sv2Active.length], true),
        );
      }
      results.push(
        await mine(
          'solo',
          sv2Active[(Number(cli('getblockcount')) + 1) % sv2Active.length],
        ),
      );
      delete process.env.STRATUM_V2_PORTS;

      delete process.env.COINBASE_VERSES;
      results.push(await mine('solo', poolTag));

      process.env.COINBASE_VERSE = short;
      results.push(await mine('solo', poolTag + ' ' + short));

      process.env.COINBASE_VERSE = tooLong85;
      results.push(await mine('pplns', poolTag));

      expect(results.some((r) => r.text.includes(tooLong85))).toBe(false);

      if (process.env.VERSE_PROOF_JSON) {
        fs.writeFileSync(
          process.env.VERSE_PROOF_JSON,
          JSON.stringify(
            {
              chain: JSON.parse(cli('getblockchaininfo')).chain,
              version: JSON.parse(cli('getnetworkinfo')).subversion,
              checkedAt: new Date().toISOString(),
              startupErrors: errors.mock.calls.map((c) => c.join(' ')),
              results,
            },
            null,
            2,
          ) + '\n',
        );
      }
    } finally {
      errors.mockRestore();
      logs.mockRestore();
    }
  }, 60000);
});
