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

  it('submits accepted blocks for all rotating verses, a single verse, and the fallback', async () => {
    const verses: string[] = process.env.VERSE_LIST_FILE
      ? JSON.parse(fs.readFileSync(process.env.VERSE_LIST_FILE, 'utf8'))
      : [
          'Romans 12:21 Be not overcome of evil, but overcome evil with good.',
          'Philippians 4:13 I can do all things through Christ which strengtheneth me.',
          'Colossians 3:23 And whatsoever ye do, do it heartily, as to the Lord',
          'Matthew 6:33 But seek ye first the kingdom of God, and his righteousness',
          'Psalm 46:10 Be still, and know that I am God',
          "Psalm 118:23 This is the LORD's doing; it is marvellous in our eyes.",
          'Psalm 127:1 Except the LORD build the house, they labour in vain',
          'James 1:17 Every good gift and every perfect gift is from above',
          '1 Corinthians 10:31 do all to the glory of God',
          'Proverbs 16:3 Commit thy works unto the LORD',
        ];
    const results: any[] = [];
    delete process.env.COINBASE_VERSE;
    process.env.COINBASE_VERSES = JSON.stringify(verses);
    for (const protocol of ['sv1', 'sv2']) {
      for (let i = 0; i < verses.length; i++) {
        const height = Number(cli('getblockcount')) + 1;
        results.push(
          await mine(
            i % 2 === 0 ? 'solo' : 'pplns',
            verses[height % verses.length],
            protocol === 'sv2',
          ),
        );
      }
    }
    delete process.env.COINBASE_VERSES;
    process.env.COINBASE_VERSE = verses[0];
    results.push(await mine('solo', verses[0]));
    process.env.COINBASE_VERSE = 'X'.repeat(100);
    const warning = jest
      .spyOn(console, 'warn')
      .mockImplementation(() => undefined);
    results.push(await mine('solo', 'Public-Pool'));
    warning.mockRestore();
    delete process.env.COINBASE_VERSE;
    results.push(await mine('pplns', 'Public-Pool'));

    expect(
      new Set(results.slice(0, verses.length).map((r) => r.text)).size,
    ).toBe(verses.length);
    if (process.env.VERSE_PROOF_JSON) {
      fs.writeFileSync(
        process.env.VERSE_PROOF_JSON,
        JSON.stringify(
          {
            chain: JSON.parse(cli('getblockchaininfo')).chain,
            version: JSON.parse(cli('getnetworkinfo')).subversion,
            checkedAt: new Date().toISOString(),
            results,
          },
          null,
          2,
        ) + '\n',
      );
    }
  }, 60000);
});
