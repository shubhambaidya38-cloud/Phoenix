import fs from "node:fs";
import path from "node:path";
import { PgDialect } from "drizzle-orm/pg-core";
import * as schema from "./schema";

type Row = Record<string, any>;

interface LocalStoreData {
  seq: Record<string, number>;
  tables: {
    notifications: Row[];
    site_settings: Row[];
    access_keys: Row[];
    access_claims: Row[];
    tg_sessions: Row[];
  };
}

const DB_FILE = process.env.VERCEL
  ? "/tmp/.pwx-local-db.json"
  : path.resolve(process.cwd(), ".pwx-local-db.json");
const dialect = new PgDialect();

function createInitialData(): LocalStoreData {
  return {
    seq: {
      notifications: 0,
      access_keys: 0,
      access_claims: 0,
    },
    tables: {
      notifications: [],
      site_settings: [],
      access_keys: [],
      access_claims: [],
      tg_sessions: [],
    },
  };
}

function reviveDates(obj: any): any {
  if (Array.isArray(obj)) return obj.map(reviveDates);
  if (obj && typeof obj === "object") {
    const out: Row = {};
    for (const [k, v] of Object.entries(obj)) {
      if (
        typeof v === "string" &&
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(v) &&
        (k.endsWith("At") || k.endsWith("_at"))
      ) {
        out[k] = new Date(v);
      } else {
        out[k] = reviveDates(v);
      }
    }
    return out;
  }
  return obj;
}

function loadStore(): LocalStoreData {
  try {
    if (fs.existsSync(DB_FILE)) {
      const raw = JSON.parse(fs.readFileSync(DB_FILE, "utf-8"));
      return {
        seq: { ...createInitialData().seq, ...(raw.seq ?? {}) },
        tables: {
          notifications: reviveDates(raw.tables?.notifications ?? []),
          site_settings: reviveDates(raw.tables?.site_settings ?? []),
          access_keys: reviveDates(raw.tables?.access_keys ?? []),
          access_claims: reviveDates(raw.tables?.access_claims ?? []),
          tg_sessions: reviveDates(raw.tables?.tg_sessions ?? []),
        },
      };
    }
  } catch {
    // ignore corrupt local file and re-initialize
  }
  return createInitialData();
}

const store: LocalStoreData = loadStore();

function persistStore() {
  try {
    fs.writeFileSync(DB_FILE, JSON.stringify(store, null, 2));
  } catch {
    // non-fatal in read-only environments
  }
}

function nextId(table: keyof LocalStoreData["seq"]): number {
  store.seq[table] = (store.seq[table] ?? 0) + 1;
  return store.seq[table];
}

function getTableName(table: any): keyof LocalStoreData["tables"] {
  const sym = Object.getOwnPropertySymbols(table).find((s) =>
    s.toString().includes("drizzle:Name"),
  );
  const name = sym ? table[sym] : table?._?.name;
  return (name || "site_settings") as keyof LocalStoreData["tables"];
}

function getColToPropMap(table: any): Record<string, string> {
  const map: Record<string, string> = {};
  for (const [prop, col] of Object.entries(table)) {
    if (col && typeof col === "object" && "name" in col) {
      map[String((col as any).name)] = prop;
    }
  }
  return map;
}

function parseValue(val: any): any {
  if (val instanceof Date) return val.getTime();
  if (typeof val === "string" && /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}/.test(val)) {
    const ts = Date.parse(val);
    if (!Number.isNaN(ts)) return ts;
  }
  return val;
}

function evalSqlPredicate(
  sqlStr: string,
  params: any[],
  row: Row,
  colToProp: Record<string, string>,
): boolean {
  if (!sqlStr.trim()) return true;

  type Tok =
    | { type: "lparen" }
    | { type: "rparen" }
    | { type: "and" }
    | { type: "or" }
    | { type: "is_null" }
    | { type: "is_not_null" }
    | { type: "op"; val: string }
    | { type: "col"; val: string }
    | { type: "param"; idx: number }
    | { type: "lit"; val: any };

  const tokens: Tok[] = [];
  let i = 0;
  while (i < sqlStr.length) {
    if (/\s/.test(sqlStr[i]!)) {
      i++;
      continue;
    }
    if (sqlStr[i] === "(") {
      tokens.push({ type: "lparen" });
      i++;
      continue;
    }
    if (sqlStr[i] === ")") {
      tokens.push({ type: "rparen" });
      i++;
      continue;
    }
    if (sqlStr[i] === "$") {
      const m = sqlStr.slice(i).match(/^\$(\d+)/);
      if (m) {
        tokens.push({ type: "param", idx: Number(m[1]) - 1 });
        i += m[0].length;
        continue;
      }
    }
    if (sqlStr[i] === '"') {
      const m = sqlStr.slice(i).match(/^"([^"]+)"(?:\."([^"]+)")?/);
      if (m) {
        tokens.push({ type: "col", val: m[2] ?? m[1]! });
        i += m[0].length;
        continue;
      }
    }
    if (sqlStr[i] === "'") {
      const m = sqlStr.slice(i).match(/^'([^']*)'/);
      if (m) {
        tokens.push({ type: "lit", val: m[1]! });
        i += m[0].length;
        continue;
      }
    }
    const opMatch = sqlStr.slice(i).match(/^(>=|<=|!=|<>|=|>|<)/);
    if (opMatch) {
      tokens.push({ type: "op", val: opMatch[1]! });
      i += opMatch[0].length;
      continue;
    }
    const wordMatch = sqlStr.slice(i).match(/^[A-Za-z_][A-Za-z0-9_]*/);
    if (wordMatch) {
      const w = wordMatch[0].toLowerCase();
      i += wordMatch[0].length;
      if (w === "and") {
        tokens.push({ type: "and" });
      } else if (w === "or") {
        tokens.push({ type: "or" });
      } else if (w === "is") {
        const rest = sqlStr.slice(i);
        const notNullMatch = rest.match(/^\s+not\s+null\b/i);
        if (notNullMatch) {
          tokens.push({ type: "is_not_null" });
          i += notNullMatch[0].length;
        } else {
          const nullMatch = rest.match(/^\s+null\b/i);
          if (nullMatch) {
            tokens.push({ type: "is_null" });
            i += nullMatch[0].length;
          }
        }
      } else if (w === "true") {
        tokens.push({ type: "lit", val: true });
      } else if (w === "false") {
        tokens.push({ type: "lit", val: false });
      } else if (w === "null") {
        tokens.push({ type: "lit", val: null });
      } else {
        tokens.push({ type: "col", val: wordMatch[0] });
      }
      continue;
    }
    i++;
  }

  let pos = 0;

  function resolveVal(tok: Tok): any {
    if (tok.type === "col") {
      const prop = colToProp[tok.val] ?? tok.val;
      return row[prop] ?? row[tok.val] ?? null;
    }
    if (tok.type === "param") return params[tok.idx];
    if (tok.type === "lit") return tok.val;
    return null;
  }

  function parseOr(): boolean {
    let left = parseAnd();
    while (tokens[pos]?.type === "or") {
      pos++;
      const right = parseAnd();
      left = left || right;
    }
    return left;
  }

  function parseAnd(): boolean {
    let left = parseAtom();
    while (tokens[pos]?.type === "and") {
      pos++;
      const right = parseAtom();
      left = left && right;
    }
    return left;
  }

  function parseAtom(): boolean {
    const tok = tokens[pos];
    if (!tok) return true;
    if (tok.type === "lparen") {
      pos++;
      const inner = parseOr();
      if (tokens[pos]?.type === "rparen") pos++;
      return inner;
    }
    const leftVal = resolveVal(tok);
    pos++;
    const next = tokens[pos];
    if (!next) return Boolean(leftVal);
    if (next.type === "is_null") {
      pos++;
      return leftVal === null || leftVal === undefined;
    }
    if (next.type === "is_not_null") {
      pos++;
      return leftVal !== null && leftVal !== undefined;
    }
    if (next.type === "op") {
      pos++;
      const rightTok = tokens[pos];
      pos++;
      const rightVal = rightTok ? resolveVal(rightTok) : null;
      const lv = parseValue(leftVal);
      const rv = parseValue(rightVal);
      if (next.val === "=") return lv === rv;
      if (next.val === "!=" || next.val === "<>") return lv !== rv;
      if (next.val === ">") return lv != null && rv != null && lv > rv;
      if (next.val === "<") return lv != null && rv != null && lv < rv;
      if (next.val === ">=") return lv != null && rv != null && lv >= rv;
      if (next.val === "<=") return lv != null && rv != null && lv <= rv;
    }
    return Boolean(leftVal);
  }

  return parseOr();
}

function projectRow(row: Row, projection?: Record<string, any>): Row {
  if (!projection) return { ...row };
  const out: Row = {};
  for (const [alias, col] of Object.entries(projection)) {
    const colName = col?.name;
    out[alias] = row[alias] ?? (colName ? row[colName] : undefined) ?? null;
  }
  return out;
}

function applyWhere(
  rows: Row[],
  whereExpr: any,
  colToProp: Record<string, string>,
): Row[] {
  if (!whereExpr) return rows;
  const { sql, params } = dialect.sqlToQuery(whereExpr);
  return rows.filter((r) => evalSqlPredicate(sql, params, r, colToProp));
}

function applyOrderBy(
  rows: Row[],
  orderExpr: any,
  colToProp: Record<string, string>,
): Row[] {
  if (!orderExpr) return rows;
  const exprs = Array.isArray(orderExpr) ? orderExpr : [orderExpr];
  const parsed = exprs.map((e) => {
    if (e && typeof e === "object" && "name" in e && !("queryChunks" in e)) {
      const colName = String((e as any).name);
      return { prop: colToProp[colName] ?? colName, desc: false };
    }
    const { sql } = dialect.sqlToQuery(e);
    const descMatch = /\bdesc\b/i.test(sql);
    const colMatch = sql.match(/"([^"]+)"(?:\."([^"]+)")?/);
    const colName = colMatch ? (colMatch[2] ?? colMatch[1]!) : sql.split(/\s+/)[0]!;
    const prop = colToProp[colName] ?? colName;
    return { prop, desc: descMatch };
  });
  return [...rows].sort((a, b) => {
    for (const { prop, desc } of parsed) {
      const av = parseValue(a[prop]);
      const bv = parseValue(b[prop]);
      if (av === bv) continue;
      if (av == null) return desc ? 1 : -1;
      if (bv == null) return desc ? -1 : 1;
      const cmp = av < bv ? -1 : 1;
      return desc ? -cmp : cmp;
    }
    return 0;
  });
}

function snakeToCamel(s: string): string {
  return s.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
}

function rowToSqlFormat(row: Row): Row {
  const out: Row = {};
  for (const [k, v] of Object.entries(row)) {
    const snake = k.replace(/[A-Z]/g, (m) => `_${m.toLowerCase()}`);
    out[snake] = v;
    out[k] = v;
  }
  return out;
}

function executeRawSql(sqlText: string, params: any[] = []): { rows: Row[]; rowCount: number } {
  const q = sqlText.replace(/\s+/g, " ").trim();

  // DDL / transaction statements
  if (
    /^(CREATE|ALTER|UPDATE access_keys SET source =|BEGIN|COMMIT|ROLLBACK)/i.test(q) &&
    !/^UPDATE (tg_sessions|access_claims)/i.test(q)
  ) {
    return { rows: [], rowCount: 0 };
  }

  // cleanupExpiredArolinkKeys
  if (/DELETE FROM access_keys/i.test(q)) {
    const source = params[0];
    const now = Date.now();
    const removed: Row[] = [];
    store.tables.access_keys = store.tables.access_keys.filter((r) => {
      const exp = r.expiresAt ? new Date(r.expiresAt).getTime() : null;
      if (r.source === source && exp !== null && exp <= now) {
        removed.push({ id: r.id });
        return false;
      }
      return true;
    });
    if (removed.length > 0) persistStore();
    return { rows: removed, rowCount: removed.length };
  }

  // POST /access/prepare
  if (/INSERT INTO access_claims/i.test(q)) {
    const tokenHash = params[0];
    const row: Row = {
      id: nextId("access_claims"),
      token_hash: tokenHash,
      created_at: new Date(),
      expires_at: new Date(Date.now() + 15 * 60 * 1000),
      claimed_at: null,
    };
    store.tables.access_claims.push(row);
    persistStore();
    return { rows: [row], rowCount: 1 };
  }

  // POST /access/claim - select claim
  if (/SELECT id FROM access_claims/i.test(q)) {
    const tokenHash = params[0];
    const now = Date.now();
    const found = store.tables.access_claims.filter(
      (r) =>
        r.token_hash === tokenHash &&
        r.claimed_at == null &&
        new Date(r.expires_at).getTime() > now,
    );
    return { rows: found.map((r) => ({ id: r.id })), rowCount: found.length };
  }

  // POST /access/claim - select arolinks_validity
  if (/SELECT value FROM site_settings/i.test(q)) {
    const found = store.tables.site_settings.filter((r) => r.key === "arolinks_validity");
    return { rows: found.map((r) => ({ value: r.value })), rowCount: found.length };
  }

  // POST /access/claim - insert access_keys
  if (/INSERT INTO access_keys/i.test(q)) {
    const intervalMatch = q.match(/INTERVAL '(\d+) hours'/i);
    const hours = intervalMatch ? Number(intervalMatch[1]) : 24;
    const row: Row = {
      id: nextId("access_keys"),
      keyHash: params[0],
      claimTokenHash: null,
      label: params[1] ?? null,
      source: params[2] ?? "arolinks",
      active: true,
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + hours * 3600 * 1000),
      claimedAt: null,
      lastUsedAt: null,
    };
    store.tables.access_keys.push(row);
    persistStore();
    return { rows: [{ id: row.id }], rowCount: 1 };
  }

  // POST /access/claim - update access_claims
  if (/UPDATE access_claims SET claimed_at/i.test(q)) {
    const id = params[0];
    let count = 0;
    for (const r of store.tables.access_claims) {
      if (r.id === id) {
        r.claimed_at = new Date();
        count++;
      }
    }
    if (count > 0) persistStore();
    return { rows: [], rowCount: count };
  }

  // tg_sessions: INSERT
  if (/INSERT INTO tg_sessions/i.test(q)) {
    const [sessionId, expiresAt] = params;
    const existing = store.tables.tg_sessions.find((r) => r.session_id === sessionId);
    if (!existing) {
      store.tables.tg_sessions.push({
        session_id: sessionId,
        code: null,
        user_id: null,
        user_name: null,
        verified: false,
        created_at: new Date(),
        code_issued_at: null,
        expires_at: expiresAt,
      });
      persistStore();
    }
    return { rows: [], rowCount: existing ? 0 : 1 };
  }

  // tg_sessions: SELECT (getSession or verifyCode)
  if (/FROM tg_sessions/i.test(q) && /^SELECT/i.test(q)) {
    const now = Date.now();
    const sessionId = params[0];
    const code = params.length > 1 ? params[1] : undefined;
    const found = store.tables.tg_sessions.filter((r) => {
      if (r.session_id !== sessionId) return false;
      if (new Date(r.expires_at).getTime() <= now) return false;
      if (r.verified !== false) return false;
      if (code !== undefined && r.code !== code) return false;
      return true;
    });
    return { rows: found.map(rowToSqlFormat), rowCount: found.length };
  }

  // tg_sessions: UPDATE setCode
  if (/UPDATE tg_sessions/i.test(q)) {
    const [sessionId, code, userId, userName, codeExpiresAt] = params;
    const now = Date.now();
    let count = 0;
    for (const r of store.tables.tg_sessions) {
      if (r.session_id === sessionId && new Date(r.expires_at).getTime() > now) {
        r.code = code;
        r.user_id = userId;
        r.user_name = userName;
        r.code_issued_at = new Date();
        r.expires_at = codeExpiresAt;
        count++;
      }
    }
    if (count > 0) persistStore();
    return { rows: [], rowCount: count };
  }

  // tg_sessions: DELETE by session_id or expires_at
  if (/DELETE FROM tg_sessions/i.test(q)) {
    const before = store.tables.tg_sessions.length;
    if (params.length > 0) {
      const sessionId = params[0];
      store.tables.tg_sessions = store.tables.tg_sessions.filter((r) => r.session_id !== sessionId);
    } else {
      const now = Date.now();
      store.tables.tg_sessions = store.tables.tg_sessions.filter(
        (r) => new Date(r.expires_at).getTime() >= now,
      );
    }
    const removed = before - store.tables.tg_sessions.length;
    if (removed > 0) persistStore();
    return { rows: [], rowCount: removed };
  }

  return { rows: [], rowCount: 0 };
}

export function createFallbackPool() {
  return {
    async query(sqlText: string, params?: any[]) {
      return executeRawSql(sqlText, params);
    },
    async connect() {
      return {
        async query(sqlText: string, params?: any[]) {
          return executeRawSql(sqlText, params);
        },
        release() {},
      };
    },
  };
}

export function createFallbackDb() {
  return {
    select(projection?: Record<string, any>) {
      return {
        from(table: any) {
          const tableName = getTableName(table);
          const colToProp = getColToPropMap(table);
          let whereExpr: any = null;
          let orderExpr: any = null;

          const run = async () => {
            let rows = [...(store.tables[tableName] ?? [])];
            rows = applyWhere(rows, whereExpr, colToProp);
            rows = applyOrderBy(rows, orderExpr, colToProp);
            return rows.map((r) => projectRow(r, projection));
          };

          const builder: any = {
            where(expr: any) {
              whereExpr = expr;
              return builder;
            },
            orderBy(expr: any) {
              orderExpr = expr;
              return builder;
            },
            then(onFulfilled: any, onRejected: any) {
              return run().then(onFulfilled, onRejected);
            },
          };
          return builder;
        },
      };
    },

    insert(table: any) {
      const tableName = getTableName(table);
      const colToProp = getColToPropMap(table);
      return {
        values(rawVal: Row | Row[]) {
          const items = Array.isArray(rawVal) ? rawVal : [rawVal];
          let conflictCfg: { target: any; set: Row } | null = null;
          let projection: Record<string, any> | undefined;

          const run = async () => {
            const results: Row[] = [];
            const tableRows = store.tables[tableName];

            for (const item of items) {
              if (conflictCfg) {
                const targetColName = conflictCfg.target?.name;
                const targetProp = targetColName
                  ? (colToProp[targetColName] ?? snakeToCamel(targetColName))
                  : "key";
                const existing = tableRows.find((r) => r[targetProp] === item[targetProp]);
                if (existing) {
                  Object.assign(existing, conflictCfg.set);
                  results.push(projectRow(existing, projection));
                  continue;
                }
              }

              const newRow: Row = { ...item };
              if (tableName === "notifications") {
                newRow.id = nextId("notifications");
                newRow.type = newRow.type ?? "info";
                newRow.active = newRow.active ?? true;
                newRow.link = newRow.link ?? null;
                newRow.linkLabel = newRow.linkLabel ?? null;
                newRow.createdAt = newRow.createdAt ?? new Date();
                newRow.expiresAt = newRow.expiresAt ?? null;
              } else if (tableName === "access_keys") {
                newRow.id = nextId("access_keys");
                newRow.label = newRow.label ?? null;
                newRow.source = newRow.source ?? "admin";
                newRow.active = newRow.active ?? true;
                newRow.createdAt = newRow.createdAt ?? new Date();
                newRow.expiresAt = newRow.expiresAt ?? null;
                newRow.claimedAt = newRow.claimedAt ?? null;
                newRow.lastUsedAt = newRow.lastUsedAt ?? null;
                newRow.claimTokenHash = newRow.claimTokenHash ?? null;
              } else if (tableName === "site_settings") {
                newRow.updatedAt = newRow.updatedAt ?? new Date();
              }
              tableRows.push(newRow);
              results.push(projectRow(newRow, projection));
            }
            persistStore();
            return results;
          };

          const builder: any = {
            onConflictDoUpdate(cfg: { target: any; set: Row }) {
              conflictCfg = cfg;
              return builder;
            },
            returning(proj?: Record<string, any>) {
              projection = proj;
              return builder;
            },
            then(onFulfilled: any, onRejected: any) {
              return run().then(onFulfilled, onRejected);
            },
          };
          return builder;
        },
      };
    },

    update(table: any) {
      const tableName = getTableName(table);
      const colToProp = getColToPropMap(table);
      return {
        set(updates: Row) {
          let whereExpr: any = null;
          let projection: Record<string, any> | undefined;

          const run = async () => {
            const rows = applyWhere(store.tables[tableName] ?? [], whereExpr, colToProp);
            const updated: Row[] = [];
            for (const r of rows) {
              Object.assign(r, updates);
              updated.push(projectRow(r, projection));
            }
            if (updated.length > 0) persistStore();
            return updated;
          };

          const builder: any = {
            where(expr: any) {
              whereExpr = expr;
              return builder;
            },
            returning(proj?: Record<string, any>) {
              projection = proj;
              return builder;
            },
            then(onFulfilled: any, onRejected: any) {
              return run().then(onFulfilled, onRejected);
            },
          };
          return builder;
        },
      };
    },

    delete(table: any) {
      const tableName = getTableName(table);
      const colToProp = getColToPropMap(table);
      let whereExpr: any = null;
      let projection: Record<string, any> | undefined;

      const run = async () => {
        const tableRows = store.tables[tableName] ?? [];
        const matched = new Set(applyWhere(tableRows, whereExpr, colToProp));
        const deleted: Row[] = [];
        store.tables[tableName] = tableRows.filter((r) => {
          if (matched.has(r)) {
            deleted.push(projectRow(r, projection));
            return false;
          }
          return true;
        });
        if (deleted.length > 0) persistStore();
        return deleted;
      };

      const builder: any = {
        where(expr: any) {
          whereExpr = expr;
          return builder;
        },
        returning(proj?: Record<string, any>) {
          projection = proj;
          return builder;
        },
        then(onFulfilled: any, onRejected: any) {
          return run().then(onFulfilled, onRejected);
        },
      };
      return builder;
    },
  };
}

export { schema };
