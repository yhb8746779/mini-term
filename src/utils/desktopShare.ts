interface Screen {
  cols: number;
  rows: number;
  snapshot(): string;
}

type Send = (ptyId: number, data: string, valid: () => boolean) => Promise<void>;
type Request = { op?: unknown; after?: unknown; grant?: unknown; data?: unknown; event?: unknown };
const limit = 256 * 1024;
const encoder = new TextEncoder();

export class DesktopShare {
  readonly id = crypto.randomUUID();
  shared = false;
  private seq = 1;
  private bytes = 0;
  private frames: string[] = [];
  private key: string | null = null;
  private expires = 0;
  private travelUntil = 0;
  files = '';
  private followLocal = false;
  get waitingForLocal() { return this.shared && this.followLocal && this.travelUntil > Date.now() && Date.now() < this.localUntil; }
  get travel() { return this.shared && this.travelUntil > Date.now() && !this.waitingForLocal; }
  allowTravel(deadline=Infinity, followLocal=false) {
    if (!this.shared || (!followLocal && (this.pending || Date.now() < this.localUntil))) return false;
    this.revoke();
    this.followLocal = followLocal;
    this.travelUntil = Math.min(deadline, Date.now() + 4*3600_000);
    return true;
  }
  private lastRead = 0;
  private ack = 0;
  private pending?: Promise<{ ack: number } | { error: string }>;
  private localUntil = 0;

  constructor(readonly ptyId: number, readonly pid: number, readonly paneId: string,
    private screen: Screen, private send: Send) {}

  get online() { return this.shared && Date.now() - this.lastRead < 3000; }
  get grant() {
    if (!this.online || Date.now() >= this.expires) this.key=null;
    return this.key;
  }

  allow() {
    if (!this.online || this.pending || Date.now() < this.localUntil) return false;
    this.revoke();
    this.key = crypto.randomUUID();
    this.expires = Date.now() + 60000;
    this.ack = 0;
    return true;
  }

  revoke() { this.key = null; this.travelUntil=0; this.followLocal=false; }
  local() {
    this.localUntil = Date.now() + 1200;
    if(this.followLocal)this.key=null;
    else this.revoke();
  }
  disconnect() {
    this.key=null;
    this.lastRead = 0;
  }
  toggle(enabled: boolean) {
    this.revoke();
    this.files="";
    this.disconnect();
    this.shared = enabled;
    this.resize();
  }
  resize() {
    this.frames = [];
    this.bytes = 0;
    this.seq++;
  }
  output(data: string) {
    if (!this.shared) return;
    this.seq++;
    this.frames.push(data);
    this.bytes += encoder.encode(data).length;
    while (this.bytes > limit || this.frames.length > 1024)
      this.bytes -= encoder.encode(this.frames.shift()!).length;
  }

  async handle(q: Request) {
    if (!this.shared) return {error:'hidden'};
    if (q.op === 'read') {
      const after = typeof q.after === 'number' && Number.isSafeInteger(q.after) ? q.after : 0;
      const floor = this.seq - this.frames.length;
      const snapshot = after < floor || after > this.seq;
      let grant = this.grant;
      this.lastRead = Date.now();
      if (!grant && this.travel && !this.pending) {
        this.expires=this.travelUntil;
        this.key=grant=crypto.randomUUID();
        this.ack=0;
      }
      return {
        seq: this.seq, reset: snapshot && after !== 0,
        data: snapshot ? this.screen.snapshot() : this.frames.slice(after - floor).join(''),
        cols: this.screen.cols, rows: this.screen.rows, grant, ack: this.ack, waitingForLocal:this.waitingForLocal,
      };
    }
    if (q.op !== 'input') return {error:'denied'};
    const grant = this.grant;
    if (!grant) return {error:'readonly'};
    if (q.grant !== grant) return {error:'stale'};
    const {data,event} = q;
    if (typeof data !== 'string' || !data || encoder.encode(data).length > 1024) return {error:'size'};
    if (typeof event !== 'number' || !Number.isSafeInteger(event) || event < 1) return {error:'event'};
    if (event <= this.ack) return {ack:this.ack, duplicate:true};
    if (event !== this.ack + 1) return {error:'gap'};
    if (this.pending) return this.pending;
    const deadline = Date.now() + 500;
    this.pending = this.send(this.ptyId, data, () => this.grant === grant && Date.now() < deadline)
      .then(() => ({ack: this.ack = event}))
      .catch(() => { if(this.key===grant)this.revoke(); return {error:'io'}; })
      .finally(() => { this.pending = undefined; });
    return this.pending;
  }
}
