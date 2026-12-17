/**
 * 화면에서 고른 연결을 맡는다: 시리얼 포트(기체·기준국 수신기)와 인터넷 RTK 보정 서비스.
 * 고른 것은 파일에 남겨 서버를 다시 켜도 이어진다. 보정 서비스 비밀번호도 들어 있어 이 파일은 깃에 올리지 않고, 화면으로 돌려주지도 않는다.
 */
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { isSlow, SerialHub, type PortStatus, type SavedPort, type SerialDriver } from './serial.ts';
import { RtkFeed, type NtripConfig, type RtkStatus } from './rtk.ts';
import type { VehicleLink } from './VehicleLink.ts';

interface Saved { ports: SavedPort[]; ntrip: NtripConfig | null }
export interface LinksStatus { ports: PortStatus[]; rtk: RtkStatus }

export class Connections {
  private readonly file: string;
  private readonly hub: SerialHub;
  private readonly rtk: RtkFeed;
  private readonly startNtrip: NtripConfig | null;

  constructor(link: VehicleLink, file: string, driver: SerialDriver, probeMs?: number) {
    this.file = file;
    const saved = this.read();
    this.startNtrip = saved.ntrip;
    this.rtk = new RtkFeed({ send: (b) => link.sendRtcm(b), where: () => link.somewhere() });
    this.hub = new SerialHub({
      driver, saved: saved.ports, probeMs, changed: () => this.write(),
      attach: (port, io) => (port.kind === 'gnss'
        ? this.rtk.attachBase(port.path, (b) => io.write(b))
        : { data: link.openStream({ address: port.path, port: port.baud }, (b) => io.write(b), isSlow(port)), close: () => undefined }),
    });
  }

  start(): void {
    this.hub.start();
    if (this.startNtrip) this.rtk.setNtrip(this.startNtrip);
  }

  stop(): void { this.hub.stop(); this.rtk.stop(); }

  async status(): Promise<LinksStatus> { return { ports: await this.hub.status(), rtk: this.rtk.status() }; }
  open(path: string): Promise<{ ok: boolean; message?: string }> { return this.hub.open(path); }
  close(path: string): { ok: boolean; message?: string } { return this.hub.close(path); }

  setNtrip(config: NtripConfig | null): { ok: boolean; message?: string } {
    // 비밀번호 칸을 비워 두면 같은 계정의 기억해 둔 것을 쓴다
    const old = this.rtk.ntripConfig();
    if (config && !config.password && old && old.user === config.user && old.host === config.host) config.password = old.password;
    const problem = this.rtk.setNtrip(config);
    if (problem) return { ok: false, message: problem };
    this.write();
    return { ok: true };
  }

  private read(): Saved {
    const empty: Saved = { ports: [], ntrip: null };
    if (!this.file) return empty;
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<Saved>;
      return { ports: Array.isArray(raw.ports) ? raw.ports.filter((p) => typeof p?.path === 'string') : [], ntrip: raw.ntrip ?? null };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') console.error('[link] 기억해 둔 연결을 읽지 못함:', (err as Error).message);
      return empty;
    }
  }

  private write(): void {
    if (!this.file) return;
    try {
      const temp = `${this.file}.tmp`;
      writeFileSync(temp, JSON.stringify({ ports: this.hub.saved(), ntrip: this.rtk.ntripConfig() } satisfies Saved, null, 2), { mode: 0o600 });
      renameSync(temp, this.file);
    } catch (err) {
      console.error('[link] 연결을 기억해 두지 못함:', (err as Error).message);
    }
  }
}
