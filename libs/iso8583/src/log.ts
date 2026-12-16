// logfmt logger, same line format as the Pascal CBS:
//   2026-12-16T22:44:20.123Z level=INFO comp=gateway evt=msg_in mti=0200 stan=000042

function quote(v: unknown): string {
  const s = v === null || v === undefined ? '' : String(v);
  if (s === '') return '""';
  return /[\s"=]/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s;
}

export function makeLogger(comp: string) {
  const write = (level: string, evt: string, kv: Record<string, unknown> = {}) => {
    const parts = [`${new Date().toISOString()} level=${level} comp=${comp} evt=${evt}`];
    for (const [k, v] of Object.entries(kv)) parts.push(`${k}=${quote(v)}`);
    process.stdout.write(parts.join(' ') + '\n');
  };
  return {
    info: (evt: string, kv?: Record<string, unknown>) => write('INFO', evt, kv),
    warn: (evt: string, kv?: Record<string, unknown>) => write('WARN', evt, kv),
    error: (evt: string, kv?: Record<string, unknown>) => write('ERROR', evt, kv),
  };
}
