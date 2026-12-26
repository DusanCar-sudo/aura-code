export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_RANK: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export interface LogEntry {
  ts: string;
  level: LogLevel;
  component: string;
  msg: string;
  [key: string]: unknown;
}

export interface Logger {
  debug(msg: string, meta?: Record<string, unknown>): void;
  info(msg: string, meta?: Record<string, unknown>): void;
  warn(msg: string, meta?: Record<string, unknown>): void;
  error(msg: string, meta?: Record<string, unknown>): void;
}

function resolveLevel(): LogLevel {
  const raw = (process.env.AURA_LOG_LEVEL || 'info').toLowerCase();
  if (raw === 'debug' || raw === 'info' || raw === 'warn' || raw === 'error') {
    return raw;
  }
  return 'info';
}

function useJsonFormat(): boolean {
  const raw = (process.env.AURA_LOG_FORMAT || '').toLowerCase();
  if (raw === 'json') return true;
  if (raw === 'text') return false;
  return process.env.NODE_ENV === 'production';
}

function serializeMeta(meta?: Record<string, unknown>): Record<string, unknown> {
  if (!meta) return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(meta)) {
    if (v instanceof Error) {
      out[k] = { name: v.name, message: v.message, stack: v.stack };
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function createLogger(component: string): Logger {
  const write = (level: LogLevel, msg: string, meta?: Record<string, unknown>): void => {
    if (LEVEL_RANK[level] < LEVEL_RANK[resolveLevel()]) return;
    const entry: LogEntry = {
      ts: new Date().toISOString(),
      level,
      component,
      msg,
      ...serializeMeta(meta),
    };
    const stream = level === 'error' || level === 'warn' ? process.stderr : process.stdout;
    if (useJsonFormat()) {
      stream.write(JSON.stringify(entry) + '\n');
    } else {
      const extra = meta && Object.keys(meta).length > 0 ? ' ' + JSON.stringify(serializeMeta(meta)) : '';
      stream.write(`[${entry.ts}] ${level.toUpperCase()} [${component}] ${msg}${extra}\n`);
    }
  };

  return {
    debug: (msg, meta) => write('debug', msg, meta),
    info: (msg, meta) => write('info', msg, meta),
    warn: (msg, meta) => write('warn', msg, meta),
    error: (msg, meta) => write('error', msg, meta),
  };
}
