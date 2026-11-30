import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DatabaseService } from '../database/database.service';
import { NATIVE_PLATFORMS } from '../generated/sync-wire';
import { DeviceMetadataDto } from './device.dto';

interface DeviceRow {
  id: string; owner_account_id: string; name: string; platform: (typeof NATIVE_PLATFORMS)[number];
  protocol_version: number; client_version: string | null; capabilities: string[];
  public_key_der: Buffer; created_at: Date; last_seen_at: Date | null; revoked_at: Date | null;
}

export interface Device {
  id: string; ownerAccountId: string; name: string; platform: (typeof NATIVE_PLATFORMS)[number];
  protocolVersion: number; clientVersion: string | null; capabilities: string[];
  publicKeyDer: Buffer; createdAt: string; lastSeenAt: string | null;
}

interface GrantRow {
  id: string; owner_account_id: string; host_device_id: string; controller_device_id: string;
  scope: 'view' | 'control'; created_at: Date; revoked_at: Date | null;
}

export interface DeviceGrant {
  id: string; hostDeviceId: string; controllerDeviceId: string; scope: 'view' | 'control'; createdAt: string;
}

@Injectable()
export class DeviceRepository {
  constructor(private readonly db: DatabaseService) {}

  async create(ownerAccountId: string, input: DeviceMetadataDto & { name: string; platform: Device['platform']; publicKeyDer: Buffer }): Promise<Device> {
    const result = await this.db.query<DeviceRow>(
      `insert into sync_devices(id,owner_account_id,name,platform,public_key_der,protocol_version,client_version,capabilities)
       values($1,$2,$3,$4,$5,$6,$7,$8::jsonb) returning *`,
      [randomUUID(), ownerAccountId, input.name.trim(), input.platform, input.publicKeyDer,
        input.protocolVersion ?? 1, input.clientVersion ?? null, JSON.stringify(input.capabilities ?? [])],
    );
    return mapDevice(result.rows[0]!);
  }

  async updateCapabilities(ownerId: string, id: string, metadata: DeviceMetadataDto): Promise<Device | undefined> {
    const result = await this.db.query<DeviceRow>(
      `update sync_devices set protocol_version=$3,client_version=$4,capabilities=$5::jsonb
       where id=$1 and owner_account_id=$2 and revoked_at is null returning *`,
      [id, ownerId, metadata.protocolVersion ?? 1, metadata.clientVersion ?? null, JSON.stringify(metadata.capabilities ?? [])]);
    return result.rows[0] ? mapDevice(result.rows[0]) : undefined;
  }

  async listOwned(ownerAccountId: string): Promise<Device[]> {
    const result = await this.db.query<DeviceRow>(
      `select * from sync_devices where owner_account_id=$1 and revoked_at is null order by created_at`, [ownerAccountId],
    );
    return result.rows.map(mapDevice);
  }

  async findOwned(ownerAccountId: string, id: string): Promise<Device | undefined> {
    const result = await this.db.query<DeviceRow>(
      `select * from sync_devices where id=$1 and owner_account_id=$2 and revoked_at is null`, [id, ownerAccountId],
    );
    return result.rows[0] ? mapDevice(result.rows[0]) : undefined;
  }

  async revoke(ownerAccountId: string, id: string): Promise<boolean> {
    return this.db.transaction(async (query) => {
      const result = await query(
        `update sync_devices set revoked_at=now() where id=$1 and owner_account_id=$2 and revoked_at is null returning id`,
        [id, ownerAccountId],
      );
      if (!result.rowCount) return false;
      await query(`update sync_device_grants set revoked_at=coalesce(revoked_at,now())
                   where revoked_at is null and (host_device_id=$1 or controller_device_id=$1)`, [id]);
      return true;
    });
  }

  async touch(id: string): Promise<void> {
    await this.db.query('update sync_devices set last_seen_at=now() where id=$1 and revoked_at is null', [id]);
  }

  async findGrant(ownerAccountId: string, hostId: string, controllerId: string): Promise<DeviceGrant | undefined> {
    const result = await this.db.query<GrantRow>(
      `select * from sync_device_grants where owner_account_id=$1 and host_device_id=$2
       and controller_device_id=$3 and revoked_at is null`, [ownerAccountId, hostId, controllerId],
    );
    return result.rows[0] ? mapGrant(result.rows[0]) : undefined;
  }

  async rememberGrant(ownerAccountId: string, hostId: string, controllerId: string, scope: 'view' | 'control'): Promise<DeviceGrant & { endedSessionIds:string[] }> {
    return this.db.transaction(async(query)=>{
      const previous=await query<GrantRow>(`select * from sync_device_grants where host_device_id=$1 and controller_device_id=$2 for update`,[hostId,controllerId]);
      const result = await query<GrantRow>(
        `insert into sync_device_grants(id,owner_account_id,host_device_id,controller_device_id,scope)
         values($1,$2,$3,$4,$5)
         on conflict(host_device_id,controller_device_id) do update set
           owner_account_id=excluded.owner_account_id, scope=excluded.scope, revoked_at=null, created_at=now()
         returning *`, [randomUUID(), ownerAccountId, hostId, controllerId, scope],
      );
      const changed=!previous.rows[0] || previous.rows[0].scope!==scope || previous.rows[0].revoked_at!==null;
      const ended=changed?await query<{id:string}>(`update sync_remote_sessions set ended_at=clock_timestamp(),end_reason='grant_scope_changed',
        recovery_consumed=true,activity_token_hash=null where host_device_id=$1 and controller_device_id=$2 and ended_at is null returning id`,[hostId,controllerId]):undefined;
      return {...mapGrant(result.rows[0]!),endedSessionIds:ended?.rows.map(row=>row.id) ?? []};
    });
  }

  async listGrants(ownerAccountId: string, hostId: string): Promise<DeviceGrant[]> {
    const result = await this.db.query<GrantRow>(
      `select * from sync_device_grants where owner_account_id=$1 and host_device_id=$2 and revoked_at is null order by created_at`,
      [ownerAccountId, hostId],
    );
    return result.rows.map(mapGrant);
  }

  async revokeGrant(ownerAccountId: string, hostId: string, grantId: string): Promise<(DeviceGrant & { endedSessionIds:string[] }) | undefined> {
    return this.db.transaction(async(query)=>{
      const result=await query<GrantRow>(
        `update sync_device_grants set revoked_at=now() where id=$1 and host_device_id=$2
         and owner_account_id=$3 and revoked_at is null returning *`, [grantId, hostId, ownerAccountId]);
      const grant=result.rows[0];
      if(!grant) return undefined;
      // Hold the grant through cleanup: a later approval must never resurrect an old code lookup.
      const ended=await query<{id:string;was_active:boolean}>(`with affected as (
        select id, ended_at is null as was_active from sync_remote_sessions where owner_account_id=$1
        and (ended_at is null or not recovery_consumed) and (
          (host_device_id=$2 and controller_device_id=$3)
          or (purpose='access-code' and host_device_id=$3 and controller_device_id=$2))
        order by id for update)
        update sync_remote_sessions s set ended_at=coalesce(s.ended_at,clock_timestamp()),
          end_reason=case when affected.was_active then 'grant_revoked' else s.end_reason end,
          recovery_consumed=true,activity_token_hash=null
        from affected where s.id=affected.id returning s.id, affected.was_active`,
        [ownerAccountId,hostId,grant.controller_device_id]);
      return {...mapGrant(grant),endedSessionIds:ended.rows.filter(row=>row.was_active).map(row=>row.id)};
    });
  }

  async audit(ownerAccountId: string, eventType: string, input: { deviceId?: string; sessionId?: string; metadata?: Record<string, unknown> } = {}): Promise<void> {
    await this.db.query(
      `insert into sync_access_events(id,owner_account_id,device_id,session_id,event_type,metadata)
       values($1,$2,$3,$4,$5,$6::jsonb)`,
      [randomUUID(), ownerAccountId, input.deviceId ?? null, input.sessionId ?? null, eventType, JSON.stringify(input.metadata ?? {})],
    );
  }
}

function mapDevice(row: DeviceRow): Device {
  return { id: row.id, ownerAccountId: row.owner_account_id, name: row.name, platform: row.platform,
    protocolVersion: row.protocol_version ?? 1, clientVersion: row.client_version ?? null, capabilities: row.capabilities ?? [],
    publicKeyDer: row.public_key_der, createdAt: row.created_at.toISOString(), lastSeenAt: row.last_seen_at?.toISOString() ?? null };
}
function mapGrant(row: GrantRow): DeviceGrant {
  return { id: row.id, hostDeviceId: row.host_device_id, controllerDeviceId: row.controller_device_id,
    scope: row.scope, createdAt: row.created_at.toISOString() };
}
