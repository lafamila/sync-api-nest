import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createHash, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { CliProfileController } from '../src/cli-profiles/cli-profile.controller';
import { CLI_PROFILE_FILES, CliProfileService, MAX_CLI_PROFILE_BYTES } from '../src/cli-profiles/cli-profile.service';

describe('public opaque signed CLI profile artifacts',()=>{
  let directory:string;
  let app:INestApplication;
  let service:CliProfileService;
  let manifest:Buffer;
  let signature:Buffer;

  beforeEach(async()=>{
    directory=await realpath(await mkdtemp(join(tmpdir(),'sync-public-profiles-')));
    const pair=generateKeyPairSync('ed25519');
    manifest=Buffer.from('{"schemaVersion":1,"sequence":1,"publicFixture":true}\n');
    signature=sign(null,manifest,pair.privateKey);
    expect(verify(null,manifest,pair.publicKey,signature)).toBe(true);
    await writeFile(join(directory,'manifest.json'),manifest);
    await writeFile(join(directory,'manifest.sig'),signature);
    await writeFile(join(directory,'claude-native-v1.json'),'{"publicFixture":"claude"}\n');
    await writeFile(join(directory,'codex-native-v1.json'),'{"publicFixture":"codex"}\n');
    service=new CliProfileService(directory,join(directory,'v2'));
    const module=await Test.createTestingModule({controllers:[CliProfileController],
      providers:[{provide:CliProfileService,useValue:service}]}).compile();
    app=module.createNestApplication({logger:false});
    app.setGlobalPrefix('api');
    await app.init();
  });
  afterEach(async()=>{ await app?.close(); await rm(directory,{recursive:true,force:true}); });

  it('preserves single-directory injection and unversioned v1 service lookups',async()=>{
    const legacy=new CliProfileService(directory);
    expect((await legacy.artifact('manifest.json')).bytes).toEqual(manifest);
    expect((await legacy.artifact('manifest.sig','v1')).bytes).toEqual(signature);
  });

  it.each(['v1','v2'])('serves the installed %s release with valid pinned Ed25519 signature and exact profile digests',async(version)=>{
    const releaseDirectory=join(__dirname,'../assets/cli-profiles',version);
    const release=new CliProfileService();
    jest.spyOn(service,'artifact').mockImplementation((name,requestedVersion)=>release.artifact(name,requestedVersion));
    const url=`/api/cli-profiles/${version}`;
    const response=await request(app.getHttpServer()).get(`${url}/manifest.json`).expect(200);
    const bytes=await readFile(join(releaseDirectory,'manifest.json'));
    expect(Buffer.from(response.text)).toEqual(bytes);
    const rawSignature=await request(app.getHttpServer()).get(`${url}/manifest.sig`).expect(200);
    // Public release-v1 root only. No Keychain, private key or sibling source is read.
    const publicKey=createPublicKey({format:'der',type:'spki',key:Buffer.concat([
      Buffer.from('302a300506032b6570032100','hex'),Buffer.from('5hiJ4Qjj/IqtpQ/B2Yp57UV3vksVmlWjKf2rS7xQ654=','base64')])});
    expect(rawSignature.body).toHaveLength(64);
    expect(verify(null,bytes,publicKey,rawSignature.body)).toBe(true);
    expect(verify(null,Buffer.concat([bytes,Buffer.from(' ')]),publicKey,rawSignature.body)).toBe(false);
    const manifest=JSON.parse(bytes.toString()) as {schemaVersion:number;sequence:number;securityFloor:number;minimumBrokerVersion:number;
      keyID:string;issuedAt:number;expiresAt:number;revokedProfileIDs:string[];profiles:{id:string;path:string;sha256:string;byteCount:number}[]};
    expect(manifest).toMatchObject({schemaVersion:1,keyID:'release-v1'});
    expect(Number.isSafeInteger(manifest.sequence)).toBe(true);
    expect(manifest.securityFloor).toBeGreaterThanOrEqual(1);
    expect(manifest.sequence).toBeGreaterThanOrEqual(manifest.securityFloor);
    expect(manifest.minimumBrokerVersion).toBeGreaterThanOrEqual(1);
    expect(manifest.expiresAt).toBeGreaterThan(Math.max(manifest.issuedAt,Date.now()/1000));
    expect(manifest.expiresAt-manifest.issuedAt).toBeLessThanOrEqual(90*86400);
    expect(manifest.profiles.map(p=>p.id).sort()).toEqual(['claude-native-v1','codex-native-v1']);
    let total=0;
    for(const profile of manifest.profiles) {
      expect(profile.path).toBe(`${profile.id}.json`);
      const asset=await request(app.getHttpServer()).get(`${url}/${profile.path}`).expect(200);
      const profileBytes=Buffer.from(asset.text);
      expect(profileBytes.length).toBe(profile.byteCount);
      expect(profileBytes).toEqual(await readFile(join(releaseDirectory,profile.path)));
      expect(createHash('sha256').update(profileBytes).digest('hex')).toBe(profile.sha256);
      expect(asset.body.id).toBe(profile.id);
      if(version==='v1') expect(asset.body).not.toHaveProperty('additionalVersions');
      if(profile.id==='codex-native-v1') {
        expect(asset.body).toMatchObject({provider:'codex',minimumVersion:'0.166.0',maximumVersion:'0.166.0'});
        if(version==='v2') expect(asset.body.additionalVersions).toEqual(['0.172.0']);
      } else {
        expect(asset.body).toMatchObject({provider:'claude',minimumVersion:'2.1.300',maximumVersion:'2.1.314'});
        if(version==='v2') expect(asset.body.additionalVersions).toEqual(['2.1.332']);
      }
      total+=profileBytes.length;
    }
    expect(total).toBeLessThanOrEqual(1048576);
    await request(app.getHttpServer()).get(`${url}/trust-roots.json`).expect(404);
  });

  describe('parallel public versions',()=>{
    const base='/api/cli-profiles';
    let v2:string;
    beforeEach(async()=>{
      v2=join(directory,'v2');
      await mkdir(v2);
      for(const file of CLI_PROFILE_FILES) {
        await writeFile(join(v2,file),file==='manifest.sig'?Buffer.alloc(64,2):JSON.stringify({version:2,file}));
      }
    });

    it('keeps the four v2 URLs independent of v1 with byte-specific GET/HEAD/304 responses',async()=>{
      for(const file of CLI_PROFILE_FILES) {
        const v1Response=await request(app.getHttpServer()).get(`${base}/v1/${file}`).expect(200);
        const url=`${base}/v2/${file}`;
        const response=await request(app.getHttpServer()).get(url).set('If-None-Match',v1Response.headers.etag).expect(200);
        const bytes=await readFile(join(v2,file));
        expect(file==='manifest.sig'?response.body:Buffer.from(response.text)).toEqual(bytes);
        expect(response.headers.etag).toBe(`"${createHash('sha256').update(bytes).digest('hex')}"`);
        expect(response.headers['cache-control']).toBe(v1Response.headers['cache-control']);
        expect(response.headers['set-cookie']).toBeUndefined();
        await request(app.getHttpServer()).get(url).set('If-None-Match',response.headers.etag).expect(304);
        await request(app.getHttpServer()).head(url).expect('Content-Length',String(bytes.length)).expect(200);
      }
    });

    it.each(['v1','v2'])('never borrows a sibling file when %s is incomplete',async(broken)=>{
      const other=broken==='v1'?'v2':'v1';
      await rm(join(broken==='v1'?directory:v2,'claude-native-v1.json'));
      await request(app.getHttpServer()).get(`${base}/${other}/manifest.json`).expect(200);
      const rejected=await request(app.getHttpServer()).get(`${base}/${broken}/manifest.json`).expect(503);
      expect(rejected.body.message).toBe('Signed CLI profiles are not available');
      expect(JSON.stringify(rejected.body)).not.toContain(directory);
    });

    it('returns 404 for unknown versions, filenames and encoded traversal',async()=>{
      for(const path of ['v3/manifest.json','V2/manifest.json','constructor/manifest.json','v2/codex-native-v2.json',
        'v2/','v2/%2e%2e%2fv1%2fmanifest.json','v2%2f..%2fv1/manifest.json']) {
        await request(app.getHttpServer()).get(`${base}/${path}`).expect(404);
      }
    });

    it('rejects a v2 directory redirected to v1',async()=>{
      await rm(v2,{recursive:true});
      await symlink(directory,v2);
      await request(app.getHttpServer()).get(`${base}/v2/manifest.json`).expect(503);
      await request(app.getHttpServer()).get(`${base}/v1/manifest.json`).expect(200);
    });
  });

  it('serves byte-identical public JSON and raw64 signature without authentication or cookies',async()=>{
    const response=await request(app.getHttpServer()).get('/api/cli-profiles/v1/manifest.json')
      .set('Cookie','unrelated=ignored').set('X-Sync-Session','not-a-credential').expect(200);
    expect(response.text).toBe(manifest.toString());
    expect(response.headers['content-type']).toContain('application/json');
    expect(response.headers['content-encoding']).toBeUndefined();
    expect(response.headers['set-cookie']).toBeUndefined();
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['cache-control']).toBe('public, max-age=300, must-revalidate');
    const raw=await request(app.getHttpServer()).get('/api/cli-profiles/v1/manifest.sig').expect(200);
    expect(raw.body).toEqual(signature);
    expect(raw.headers['content-type']).toBe('application/octet-stream');
    for(const file of CLI_PROFILE_FILES) expect((await service.artifact(file)).bytes.length).toBeLessThanOrEqual(MAX_CLI_PROFILE_BYTES);
  });
  it('supports conditional GET and HEAD with content-specific ETags',async()=>{
    const first=await request(app.getHttpServer()).get('/api/cli-profiles/v1/manifest.json').expect(200);
    expect(first.headers.etag).toMatch(/^"[a-f0-9]{64}"$/);
    const cached=await request(app.getHttpServer()).get('/api/cli-profiles/v1/manifest.json').set('If-None-Match',first.headers.etag).expect(304);
    expect(cached.text).toBe('');
    const head=await request(app.getHttpServer()).head('/api/cli-profiles/v1/manifest.json').expect(200);
    expect(head.headers['content-length']).toBe(String(manifest.length));
    expect(head.text).toBeUndefined();
    await writeFile(join(directory,'manifest.json'),Buffer.concat([manifest,Buffer.from(' ')]));
    const changed=await request(app.getHttpServer()).get('/api/cli-profiles/v1/manifest.json').set('If-None-Match',first.headers.etag).expect(200);
    expect(changed.headers.etag).not.toBe(first.headers.etag);
  });
  it.each(['../manifest.json','/etc/passwd','trust-roots.json','private-key.pem','.env','manifest.json.gz','codex-native-v2.json'])
  ('never opens unallowlisted artifact %s',async(name)=>{
    await expect(service.artifact(name)).rejects.toMatchObject({status:404});
  });
  it('returns404 for unknown files/encoded traversal and does not expose static directory contents',async()=>{
    for(const path of ['trust-roots.json','manifest.json.gz','%2e%2e%2fmanifest.json']) {
      await request(app.getHttpServer()).get(`/api/cli-profiles/v1/${path}`).expect(404);
    }
    await request(app.getHttpServer()).get('/api/cli-profiles/v1/').expect(404);
    await request(app.getHttpServer()).post('/api/cli-profiles/v1/manifest.json').expect(404);
  });
  it.each(['missing-signature','short-signature','long-signature','missing-profile','symlink','directory','oversized','empty'] as const)
  ('fails closed with sanitized503 for %s',async(kind)=>{
    if(kind==='missing-signature') await rm(join(directory,'manifest.sig'));
    if(kind==='short-signature') await writeFile(join(directory,'manifest.sig'),Buffer.alloc(63));
    if(kind==='long-signature') await writeFile(join(directory,'manifest.sig'),Buffer.alloc(65));
    if(kind==='missing-profile') await rm(join(directory,'codex-native-v1.json'));
    if(kind==='symlink') { await rm(join(directory,'manifest.json')); await symlink('claude-native-v1.json',join(directory,'manifest.json')); }
    if(kind==='directory') { await rm(join(directory,'manifest.json')); await mkdir(join(directory,'manifest.json')); }
    if(kind==='oversized') await writeFile(join(directory,'manifest.json'),Buffer.alloc(65537,32));
    if(kind==='empty') await writeFile(join(directory,'manifest.json'),Buffer.alloc(0));
    const result=await request(app.getHttpServer()).get('/api/cli-profiles/v1/manifest.json').expect(503);
    expect(JSON.stringify(result.body)).not.toContain(directory);
    expect(result.body.message).toBe('Signed CLI profiles are not available');
  });
  it('bounds all public artifacts at65536 bytes without parsing/re-encoding their signed data',async()=>{
    const bytes=Buffer.alloc(65536,32);
    await writeFile(join(directory,'manifest.json'),bytes);
    expect((await service.artifact('manifest.json')).bytes).toEqual(bytes);
    await writeFile(join(directory,'codex-native-v1.json'),Buffer.alloc(65537,32));
    await expect(service.artifact('manifest.json')).rejects.toMatchObject({status:503});
  });
  it('rejects a redirected artifact directory, not just final-file symlinks',async()=>{
    const link=join(directory,'redirect');
    await symlink(directory,link);
    await expect(new CliProfileService(link).artifact('manifest.json')).rejects.toMatchObject({status:503});
  });
});
