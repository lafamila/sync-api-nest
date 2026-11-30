import 'reflect-metadata';
import crypto, { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { DeviceController } from '../src/devices/device.controller';
import { DeviceProofService } from '../src/devices/device-proof.service';
import { ModeEpochDto, SetBrowserModeDto } from '../src/devices/device.dto';
import { DeviceService } from '../src/devices/device.service';
import { Device } from '../src/devices/device.repository';
import { ModeService } from '../src/devices/mode.service';
import { RedisService } from '../src/redis/redis.service';
import { RemoteSessionService } from '../src/sessions/remote-session.service';
import { loadConfig } from '../src/config/app-config';
import { SyncConfigService } from '../src/config/config.service';
import { RequestSecurityService } from '../src/common/request-security.service';
import { sha256 } from '../src/common/crypto';
import { deviceProof } from '../src/generated/sync-wire';
import { testConfig } from './helpers';

const account = { id:randomUUID(), name:'Owner', permission:'member' as const };
const session = { account, source:'native' as const, platform:'macos' as const, databaseId:randomUUID(), token:'test', csrfHash:'' };

describe('desktop mode contract', () => {
  it('accepts just the proof, epoch and (PATCH only) strict boolean', async () => {
    const proof = { deviceId:randomUUID(), challengeId:'x'.repeat(32), signature:'YQ==', epoch:randomUUID() };
    const options = { whitelist:true, forbidNonWhitelisted:true };
    expect(await validate(plainToInstance(ModeEpochDto,proof),options)).toEqual([]);
    expect(await validate(plainToInstance(SetBrowserModeDto,{...proof,allowBrowser:false}),options)).toEqual([]);
    for (const fields of [{allowBrowser:true},{ttlSeconds:300},{code:'123456'},{permanent:true},{epoch:null},{signature:undefined}]) {
      expect(await validate(plainToInstance(ModeEpochDto,{...proof,...fields}),options)).not.toEqual([]);
    }
    for (const allowBrowser of [undefined,null,'false',0]) {
      expect(await validate(plainToInstance(SetBrowserModeDto,{...proof,allowBrowser}),options)).not.toEqual([]);
    }
  });

  it('honors explicit shorter caps, even below the normal default', async () => {
    const env = { DATABASE_URL:'test', REDIS_URL:'test' };
    for (const cap of [3600,86400]) {
      expect(loadConfig({...env,SYNC_MODE_MAX_TTL_SECONDS:String(cap)})).toMatchObject({
        modeDefaultTtlSeconds:Math.min(43200,cap),modeMaxTtlSeconds:cap,
      });
    }
    expect(() => loadConfig({...env,SYNC_MODE_MAX_TTL_SECONDS:'0'})).toThrow();
    const configured = new SyncConfigService(testConfig({modeMaxTtlSeconds:86400}));
    const write = jest.fn();
    const service = new ModeService(configured,{client:{set:write}} as never,{} as never);
    await expect(service.set(account,{id:randomUUID(),platform:'macos'} as Device,
      {enabled:true,allowBrowser:true,ttlSeconds:86401})).rejects.toMatchObject({status:400});
    expect(write).not.toHaveBeenCalled();
  });
});

// Explicit disposable loopback Redis only. No DB, default Redis URL, FLUSH or shared keys.
const redisUrl = process.env.SYNC_DESKTOP_MODE_TEST_REDIS_URL;
(redisUrl ? describe : describe.skip)('desktop mode with isolated Redis', () => {
  let redis: RedisService, modes: ModeService, controller: DeviceController, proofs: DeviceProofService, host: Device;
  const keys = generateKeyPairSync('ec',{namedCurve:'prime256v1'});
  const endWhere = jest.fn(async (_where:string,_params:readonly unknown[],_reason:string) => []);
  const modeKey = () => redis.key('mode',host.id);
  const expiry = () => redis.client.call('PEXPIRETIME',modeKey());
  const start = async (allowBrowser=true) => {
    const result = await modes.set(account,host,{enabled:true,allowBrowser,ttlSeconds:600});
    return { mode:result.mode!, code:result.code! };
  };
  const proof = async (epoch:string) => {
    const challenge = await proofs.challenge(account,host.id);
    const signature = sign('sha256', Buffer.from(deviceProof(host.id,challenge.id,challenge.nonce)), keys.privateKey).toString('base64');
    return {deviceId:host.id,challengeId:challenge.id,signature,epoch};
  };
  beforeAll(async () => {
    if (!redisUrl || !/^redis:\/\/127\.0\.0\.1:\d+$/.test(redisUrl) || new URL(redisUrl).port === '6379') {
      throw new Error('A disposable Redis on a non-default loopback port is required');
    }
    const config = new SyncConfigService(testConfig({redisUrl,redisKeyPrefix:'sync:test:desktop-mode:'+randomUUID(),pinFailureLimit:2}));
    redis = new RedisService(config);
    await redis.onModuleInit();
    const sessions = new RemoteSessionService({endWhere,snapshotHostEpochs:async()=>[]} as never,{emit:jest.fn()} as never,{} as never);
    modes = new ModeService(config,redis,sessions);
    const devices = {findOwned:async (owner:string,id:string) => owner === account.id && id === host.id ? host : undefined};
    proofs = new DeviceProofService(config,redis,devices as never);
    const service = new DeviceService(devices as never,proofs,modes,sessions,{} as never,{} as never,redis,{} as never,config);
    controller = new DeviceController(service,proofs,new RequestSecurityService(config));
  });
  beforeEach(() => {
    host = {id:randomUUID(),ownerAccountId:account.id,platform:'macos',name:'Host',protocolVersion:1,capabilities:[],
      publicKeyDer:keys.publicKey.export({type:'spki',format:'der'}),clientVersion:null,lastSeenAt:null,createdAt:new Date().toISOString()};
    endWhere.mockClear();
  });
  afterEach(() => { jest.restoreAllMocks(); });
  afterAll(async () => { if (redis) await redis.onApplicationShutdown(); });

  it('preserves the legacy PIN and absolute deadline across OFF/ON; same-value PATCH never reissues', async () => {
    const {mode,code} = await start();
    const deadline = await expiry();
    const req = {syncSession:session} as never;
    const patch = async (epoch:string,allowBrowser:boolean) => controller.browserMode(req,host.id,{...await proof(epoch),allowBrowser});
    expect(await patch(mode.epoch,true)).toEqual({mode});
    expect(endWhere).not.toHaveBeenCalled();
    const off = await patch(mode.epoch,false);
    expect(off).toEqual({mode:{...mode,epoch:expect.any(String),allowBrowser:false}});
    expect(off.mode.epoch).not.toBe(mode.epoch);
    expect(await expiry()).toBe(deadline);
    await expect(modes.verifyPin(account,host.id,code,'test')).rejects.toMatchObject({status:403});
    const on = await patch(off.mode.epoch,true);
    expect(on).toEqual({mode:{...mode,epoch:expect.any(String)}});
    expect(on.mode.epoch).not.toBe(off.mode.epoch);
    expect(await expiry()).toBe(deadline);
    await expect(modes.verifyPin(account,host.id,code,'test')).resolves.toMatchObject({epoch:on.mode.epoch});
    await expect(patch(mode.epoch,true)).rejects.toMatchObject({status:409});
    expect(endWhere.mock.calls.map(call=>call[1])).toEqual([[host.id,mode.epoch],[host.id,off.mode.epoch]]);
  });

  it('requires native host proof, rejects replay/other device, returns a different PIN only to the host', async () => {
    host.platform='windows';
    const {mode,code} = await start(false);
    const deadline = await expiry();
    const input = await proof(mode.epoch);
    const req = {syncSession:session} as never;
    const web = {syncSession:{...session,source:'web',csrfHash:sha256('csrf')},
      headers:{origin:'http://localhost:3053',cookie:'sync_csrf=csrf','x-csrf-token':'csrf'}} as never;
    expect(() => controller.rotateCode(web,host.id,input)).toThrow('Native session');
    await expect(controller.rotateCode(req,randomUUID(),input)).rejects.toMatchObject({status:403});
    await expect(controller.rotateCode(req,host.id,{...await proof(mode.epoch),signature:'YQ=='})).rejects.toMatchObject({status:403});
    const draw = jest.spyOn(crypto,'randomInt').mockImplementationOnce(() => Number(code));
    const rotated = await controller.rotateCode(req,host.id,input);
    expect(draw.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(rotated.code).toMatch(/^\d{6}$/);
    expect(rotated.code).not.toBe(code);
    expect(rotated.mode).toEqual({...mode,epoch:expect.any(String)});
    expect(rotated.mode.epoch).not.toBe(mode.epoch);
    expect(await expiry()).toBe(deadline);
    await expect(controller.rotateCode(req,host.id,input)).rejects.toMatchObject({status:403});
    expect(await modes.get(account.id,host.id)).toEqual(rotated.mode);
    const stored = JSON.parse((await redis.client.get(modeKey()))!);
    expect(Object.values(stored)).not.toContain(rotated.code);
    await expect(modes.verifyPin(account,host.id,rotated.code!,'test')).rejects.toMatchObject({status:403});
    await modes.editDesktop(account,host,rotated.mode.epoch,{allowBrowser:true});
    await expect(modes.verifyPin(account,host.id,code,'test')).rejects.toMatchObject({status:403});
    await expect(modes.verifyPin(account,host.id,rotated.code!,'test')).resolves.toBeDefined();
  });

  it('allows only one writer per epoch; stale PIN checks cannot lock or enter the replacement', async () => {
    const {mode,code} = await start();
    const stale = await modes.require(account.id,host.id);
    const attempts = await Promise.allSettled([
      modes.editDesktop(account,host,mode.epoch,{allowBrowser:false}),
      modes.editDesktop(account,host,mode.epoch,'rotate-code'),
    ]);
    expect(attempts.filter(result=>result.status==='fulfilled')).toHaveLength(1);
    expect(attempts.filter(result=>result.status==='rejected')).toMatchObject([{reason:{status:409}}]);
    expect(endWhere).toHaveBeenCalledTimes(1);
    // Simulate two reads that finished before the winning CAS, including a no-op PATCH.
    jest.spyOn(modes,'require').mockResolvedValueOnce(stale).mockResolvedValueOnce(stale);
    await expect(modes.editDesktop(account,host,mode.epoch,{allowBrowser:true})).rejects.toMatchObject({status:409});
    await expect(modes.editDesktop(account,host,mode.epoch,'rotate-code')).rejects.toMatchObject({status:409});
    jest.spyOn(modes,'require').mockResolvedValueOnce(stale).mockResolvedValueOnce(stale);
    for (const candidate of [code,'wrong']) await expect(modes.verifyPin(account,host.id,candidate,'test')).rejects.toMatchObject({status:403});
    expect(await redis.client.get(redis.key('pin-fail',sha256(account.id),host.id,mode.epoch))).toBeNull();
    expect(await modes.get(account.id,host.id)).not.toBeNull();
  });

  it('legacy reissue/disable clean only the epoch replaced by their atomic Redis write', async () => {
    const {mode} = await start();
    const reissued = await start();
    expect(reissued.mode.epoch).not.toBe(mode.epoch);
    expect(endWhere).toHaveBeenCalledWith('host_device_id=$1 and mode_epoch=$2',[host.id,mode.epoch],'mode_reissued');
    let newer: Awaited<ReturnType<typeof start>> | undefined;
    endWhere.mockImplementationOnce(async (where,params,reason) => {
      newer = await start();
      expect(where).toBe('host_device_id=$1 and mode_epoch=any($2::uuid[])');
      expect(params).toEqual([host.id,[reissued.mode.epoch]]);
      expect(reason).toBe('mode_disabled');
      return [];
    });
    expect(await modes.set(account,host,{enabled:false,allowBrowser:false})).toEqual({mode:null});
    expect(await modes.get(account.id,host.id)).toEqual(newer!.mode);
  });

  it('carries both lockout counters across toggles and rotation; late cleanup targets exactly the locked epoch', async () => {
    const {mode} = await start();
    await expect(modes.verifyPin(account,host.id,'wrong','ip')).rejects.toMatchObject({status:403});
    const off = await modes.editDesktop(account,host,mode.epoch,{allowBrowser:false});
    const rotate = await modes.editDesktop(account,host,off.mode.epoch,'rotate-code');
    const on = await modes.editDesktop(account,host,rotate.mode.epoch,{allowBrowser:true});
    expect(await redis.client.mget(redis.key('pin-fail',sha256(account.id),host.id,mode.epoch),
      redis.key('pin-ip',sha256('ip'),host.id,mode.epoch))).toEqual(['1','1']);
    let newer: Awaited<ReturnType<typeof start>> | undefined;
    endWhere.mockImplementationOnce(async (where,params,reason) => {
      expect(await modes.get(account.id,host.id)).toBeNull();
      await expect(modes.editDesktop(account,host,on.mode.epoch,'rotate-code')).rejects.toMatchObject({status:403});
      newer = await start();
      expect(where).toBe('host_device_id=$1 and mode_epoch=$2');
      expect(params).toEqual([host.id,on.mode.epoch]);
      expect(reason).toBe('pin_locked');
      return [];
    });
    await expect(modes.verifyPin(account,host.id,'wrong','ip')).rejects.toMatchObject({status:429});
    expect(await modes.get(account.id,host.id)).toEqual(newer!.mode);
  });

  it('does not mutate mobile, foreign-owned, expired, missing or TTL-less modes', async () => {
    const {mode} = await start();
    for (const edit of ['rotate-code',{allowBrowser:false}] as const) {
      for (const platform of ['android','ios'] as const) {
        await expect(modes.editDesktop(account,{...host,platform},mode.epoch,edit)).rejects.toMatchObject({status:400});
      }
      await expect(modes.editDesktop({...account,id:randomUUID()},host,mode.epoch,edit)).rejects.toMatchObject({status:403});
    }
    const raw = (await redis.client.get(modeKey()))!;
    await redis.client.persist(modeKey());
    await expect(modes.editDesktop(account,host,mode.epoch,'rotate-code')).rejects.toMatchObject({status:409});
    await redis.client.set(modeKey(),JSON.stringify({...JSON.parse(raw),expiresAt:new Date(0).toISOString()}),'EX',60);
    await expect(modes.editDesktop(account,host,mode.epoch,'rotate-code')).rejects.toMatchObject({status:403});
    await redis.client.del(modeKey());
    await expect(modes.editDesktop(account,host,mode.epoch,'rotate-code')).rejects.toMatchObject({status:403});
    expect(endWhere).not.toHaveBeenCalled();
  });
});
