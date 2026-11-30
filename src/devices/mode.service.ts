import { BadRequestException, ConflictException, ForbiddenException, HttpException, HttpStatus, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { randomInt, randomUUID } from 'node:crypto';
import { hmac256, sha256 } from '../common/crypto';
import { Account } from '../common/request';
import { SyncConfigService } from '../config/config.service';
import { RedisService } from '../redis/redis.service';
import { RemoteSessionService } from '../sessions/remote-session.service';
import { Device } from './device.repository';

export interface AccessMode { epoch: string; expiresAt: string; allowBrowser: boolean; allowControl: boolean }
interface StoredMode extends AccessMode { hostId: string; ownerAccountId: string; codeHash: string; pinNamespace?: string }

const editModeScript = `
  local raw = redis.call('GET', KEYS[1])
  if not raw or redis.call('PTTL', KEYS[1]) <= 0 then return 0 end
  local mode = cjson.decode(raw)
  if mode.ownerAccountId ~= ARGV[1] or mode.epoch ~= ARGV[2] or mode.expiresAt <= ARGV[3] then return 0 end
  if ARGV[4] ~= '' then redis.call('SET', KEYS[1], ARGV[4], 'KEEPTTL') end
  return 1`;

const verifyPinScript = `
  local raw = redis.call('GET', KEYS[1])
  local ttl = redis.call('PTTL', KEYS[1])
  if not raw or ttl <= 0 then return {'NO_MODE'} end
  local mode = cjson.decode(raw)
  if mode.ownerAccountId ~= ARGV[1] or mode.epoch ~= ARGV[2] or mode.allowBrowser ~= true or mode.expiresAt <= ARGV[3] then
    return {'NO_MODE'}
  end
  if mode.codeHash ~= ARGV[4] then
    local a = redis.call('INCR', KEYS[2])
    local i = redis.call('INCR', KEYS[3])
    redis.call('PEXPIRE', KEYS[2], ttl)
    redis.call('PEXPIRE', KEYS[3], ttl)
    local limit = tonumber(ARGV[5])
    if a >= limit or i >= limit * 4 then
      redis.call('DEL', KEYS[1])
      return {'LOCKED'}
    end
    return {'INVALID'}
  end
  redis.call('DEL', KEYS[2], KEYS[3])
  return {'OK',raw}`;

@Injectable()
export class ModeService {
  constructor(
    private readonly config: SyncConfigService,
    private readonly redis: RedisService,
    private readonly sessions: RemoteSessionService,
  ) {}

  async set(account: Account, host: Device, input: { enabled: boolean; allowBrowser: boolean; allowControl?: boolean; ttlSeconds?: number }): Promise<{ mode: AccessMode | null; code?: string }> {
    if (input.allowBrowser && host.platform !== 'macos' && host.platform !== 'windows') throw new BadRequestException('Browser access is desktop-only');
    if (input.allowControl && host.platform !== 'android') throw new BadRequestException('Remote input mode is Android-only');
    if (!input.enabled) {
      // Freeze orphaned DB authority before GETDEL; an enable after it owns a new epoch.
      let epochs: string[] = [];
      try {
        epochs = await this.sessions.snapshotHostEpochs(host.id);
      } finally {
        // Fail closed even if the DB snapshot fails. A retry can still find the orphaned rows.
        const previous = await this.redis.client.getdel(this.modeKey(host.id));
        if (previous) epochs.push((JSON.parse(previous) as StoredMode).epoch);
        if (epochs.length) await this.sessions.endDisabledEpochs(host.id, epochs);
      }
      return { mode: null };
    }
    this.assertConfigured();
    const ttl = input.ttlSeconds ?? this.config.config.modeDefaultTtlSeconds;
    if (ttl > this.config.config.modeMaxTtlSeconds) throw new BadRequestException('Mode ttlSeconds exceeds policy');
    const code = newCode();
    const epoch = randomUUID();
    const stored: StoredMode = {
      hostId: host.id, ownerAccountId: account.id, epoch, allowBrowser: input.allowBrowser, allowControl: input.allowControl===true,
      expiresAt: new Date(Date.now() + ttl * 1000).toISOString(),
      codeHash: this.codeHash(host.id, epoch, code),
    };
    const previous = await this.redis.client.set(this.modeKey(host.id), JSON.stringify(stored), 'PXAT', Date.parse(stored.expiresAt), 'GET');
    if (previous) await this.sessions.endForHostEpoch(host.id, JSON.parse(previous).epoch, 'mode_reissued');
    return { mode: publicMode(stored), ...(host.platform==='macos' || host.platform==='windows'?{code}:{}) };
  }

  async editDesktop(account: Account, host: Device, epoch: string, edit: 'rotate-code' | { allowBrowser: boolean }): Promise<{ mode: AccessMode; code?: string }> {
    this.assertConfigured();
    if (host.platform !== 'macos' && host.platform !== 'windows') throw new BadRequestException('Mode edits are desktop-only');
    const current = await this.require(account.id, host.id);
    if (current.epoch !== epoch) throw new ConflictException('Mode epoch is stale');

    // Legacy records used their first public epoch for the HMAC and both lockout counters.
    const pinNamespace = current.pinNamespace ?? current.epoch;
    let next = current;
    let code: string | undefined;
    if (edit === 'rotate-code') {
      let codeHash: string;
      do {
        code = newCode();
        codeHash = this.codeHash(host.id, pinNamespace, code);
      } while (codeHash === current.codeHash);
      next = { ...current, epoch:randomUUID(), pinNamespace, codeHash };
    } else if (edit.allowBrowser !== current.allowBrowser) {
      next = { ...current, epoch:randomUUID(), pinNamespace, allowBrowser:edit.allowBrowser };
    }
    const changed = next !== current;
    const applied = await this.redis.client.eval(editModeScript, 1, this.modeKey(host.id),
      account.id, epoch, new Date().toISOString(), changed ? JSON.stringify(next) : '');
    if (applied !== 1) throw new ConflictException('Mode changed or expired');
    if (changed) await this.sessions.endForHostEpoch(host.id, epoch, 'mode_reissued');
    return { mode:publicMode(next), ...(code !== undefined ? {code} : {}) };
  }

  async get(ownerAccountId: string, hostId: string): Promise<AccessMode | null> {
    const stored = await this.getStored(hostId);
    return stored?.ownerAccountId === ownerAccountId ? publicMode(stored) : null;
  }

  async require(ownerAccountId: string, hostId: string): Promise<StoredMode> {
    const mode = await this.getStored(hostId);
    if (!mode || mode.ownerAccountId !== ownerAccountId) throw new ForbiddenException('Remote mode is not active');
    return mode;
  }

  async verifyPin(account: Account, hostId: string, code: string, ip: string): Promise<StoredMode> {
    this.assertConfigured();
    const mode = await this.require(account.id, hostId);
    const namespace = mode.pinNamespace ?? mode.epoch;
    const accountFailures = this.redis.key('pin-fail', sha256(account.id), hostId, namespace);
    const ipFailures = this.redis.key('pin-ip', sha256(ip || 'unknown'), hostId, namespace);
    const result = await this.redis.client.eval(
      verifyPinScript, 3, this.modeKey(hostId), accountFailures, ipFailures, account.id, mode.epoch,
      new Date().toISOString(), this.codeHash(hostId, namespace, code), this.config.config.pinFailureLimit,
    ) as string[];
    if (result[0] === 'OK') return JSON.parse(result[1]!) as StoredMode;
    if (result[0] === 'LOCKED') {
      await this.sessions.endForHostEpoch(hostId, mode.epoch, 'pin_locked');
      throw new HttpException('PIN is locked; re-enable remote mode to issue a new code', HttpStatus.TOO_MANY_REQUESTS);
    }
    throw new ForbiddenException('Remote mode or PIN is invalid');
  }

  async clear(hostId: string): Promise<void> { await this.redis.client.del(this.modeKey(hostId)); }
  private async getStored(hostId: string): Promise<StoredMode | undefined> {
    const raw = await this.redis.client.get(this.modeKey(hostId));
    if (!raw) return undefined;
    const mode = JSON.parse(raw) as StoredMode;
    mode.allowControl=mode.allowControl===true;
    if (!(Date.parse(mode.expiresAt) > Date.now())) return undefined;
    return mode;
  }
  private codeHash(hostId: string, namespace: string, code: string): string {
    return hmac256(this.config.config.pinPepper!, `${hostId}:${namespace}:${code}`);
  }
  private assertConfigured(): void {
    if (!this.config.modeConfigured) throw new ServiceUnavailableException('Remote mode PIN security is not configured');
  }
  private modeKey(hostId: string): string { return this.redis.key('mode', hostId); }
}

function publicMode(mode: StoredMode): AccessMode { return { epoch: mode.epoch, expiresAt: mode.expiresAt, allowBrowser: mode.allowBrowser, allowControl: mode.allowControl===true }; }
function newCode(): string { return randomInt(0, 1_000_000).toString().padStart(6, '0'); }
