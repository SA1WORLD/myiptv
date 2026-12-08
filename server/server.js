const { importXtream } = require("./xtream");
const v4 = require("./v4");
const http = require("node:http"),
  crypto = require("node:crypto"),
  fs = require("node:fs"),
  path = require("node:path");
const { Pool } = require("pg");
const db = new Pool({ connectionString: process.env.DATABASE_URL });
const hash = (p, s = crypto.randomBytes(16).toString("hex")) =>
  s + ":" + crypto.scryptSync(p, s, 64).toString("hex");
const token = () => crypto.randomBytes(32).toString("hex");
const digest = (t) => crypto.createHash("sha256").update(t).digest("hex");
const q = (s, p = []) => db.query(s, p);
const valid = (u) => {
  try {
    return ["http:", "https:"].includes(new URL(u).protocol);
  } catch {
    return false;
  }
};
const types = ["البث المباشر", "أفلام", "مسلسلات"];
async function body(r) {
  let a = [],
    n = 0;
  for await (const b of r) {
    n += b.length;
    if (n > 20e6) throw Object.assign(Error("الطلب كبير"), { status: 413 });
    a.push(b);
  }
  const value = JSON.parse(Buffer.concat(a).toString() || "{}");
  if (!value || typeof value !== "object") throw new SyntaxError();
  return value;
}
async function init() {
  await q(
    `CREATE TABLE IF NOT EXISTS accounts(username text PRIMARY KEY, password text NOT NULL, expires timestamptz NOT NULL, enabled boolean DEFAULT true, admin boolean DEFAULT false); CREATE TABLE IF NOT EXISTS sessions(token text PRIMARY KEY, username text REFERENCES accounts ON DELETE CASCADE, expires timestamptz); CREATE TABLE IF NOT EXISTS media(id text PRIMARY KEY, data jsonb NOT NULL); CREATE TABLE IF NOT EXISTS v4_resellers(id text PRIMARY KEY,name text NOT NULL,points integer NOT NULL DEFAULT 0 CHECK(points>=0)); CREATE TABLE IF NOT EXISTS v4_ledger(id bigserial PRIMARY KEY,reseller_id text REFERENCES v4_resellers(id),delta integer NOT NULL,created timestamptz DEFAULT now()); CREATE TABLE IF NOT EXISTS v4_plans(id text PRIMARY KEY,hours integer NOT NULL CHECK(hours>0),cost integer NOT NULL CHECK(cost>=0)); INSERT INTO v4_plans VALUES ('trial',24,0),('month',720,1),('quarter',2160,3),('half',4320,6),('year',8760,12),('15months',10800,15) ON CONFLICT DO NOTHING; ALTER TABLE accounts ADD COLUMN IF NOT EXISTS phone text NOT NULL DEFAULT ''; ALTER TABLE accounts ADD COLUMN IF NOT EXISTS notes text NOT NULL DEFAULT '';`,
  );
  if (!process.env.ADMIN_PASSWORD || process.env.ADMIN_PASSWORD.length < 16)
    throw Error("ADMIN_PASSWORD must be at least 16 characters");
  await v4.migrate(db);
  await q(
    "INSERT INTO accounts(username,password,expires,admin) VALUES($1,$2,$3,true) ON CONFLICT DO NOTHING",
    ["admin", hash(process.env.ADMIN_PASSWORD), "2099-01-01"],
  );
}
const attempts = new Map();
let loginsInProgress = 0;
const server = http.createServer(async (r, s) => {
  s.setHeader("Access-Control-Allow-Origin", "*");
  s.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
  s.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  s.setHeader("Cache-Control", "no-store");
  s.setHeader("X-Content-Type-Options", "nosniff");
  s.setHeader("X-Frame-Options", "DENY");
  s.setHeader("Referrer-Policy", "no-referrer");
  const send = (v, c = 200) => {
    s.writeHead(c, { "Content-Type": "application/json; charset=utf-8" });
    s.end(JSON.stringify(v));
    return true;
  };
  try {
    let u = new URL(r.url, "http://localhost"),
      p = u.pathname,
      m = r.method;
    if (m === "OPTIONS") {
      s.writeHead(204);
      return s.end();
    }
    if (p === "/health" && m === "GET") {
      await q("SELECT 1");
      return send({ ok: true, version: "4.0.0" });
    }
    if (m === "GET" && ["/", "/admin.js", "/style.css"].includes(p)) {
      let f = p === "/" ? "index.html" : p.slice(1);
      s.writeHead(200, {
        "Content-Type": f.endsWith(".js")
          ? "application/javascript"
          : f.endsWith(".css")
            ? "text/css"
            : "text/html; charset=utf-8",
        "Content-Security-Policy":
          "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'",
      });
      return s.end(fs.readFileSync(path.join(__dirname, "public", f)));
    }
    if (p === "/api/login" && m === "POST") {
      let b = await body(r),
        ip = r.socket.remoteAddress + ":" + String(b.username).slice(0, 64),
        a = attempts.get(ip) || { n: 0, t: Date.now() };
      if (Date.now() - a.t > 600000) a = { n: 0, t: Date.now() };
      if (++a.n > 15) return send({ error: "حاول لاحقاً" }, 429);
      if (attempts.size >= 10000 && !attempts.has(ip)) {
        for (const [key, value] of attempts)
          if (Date.now() - value.t > 600000) attempts.delete(key);
        if (attempts.size >= 10000) return send({ error: "حاول لاحقاً" }, 429);
      }
      attempts.set(ip, a);
      if (loginsInProgress >= 8) return send({ error: "حاول لاحقاً" }, 429);
      loginsInProgress++;
      let result;
      try {
        result = await v4.login(db, b);
      } finally {
        loginsInProgress--;
      }
      if (!result)
        return send({ error: "بيانات غير صحيحة أو اشتراك منتهي" }, 401);
      if (result.error) return send({ error: result.error }, result.status);
      attempts.delete(ip);
      return send(result);
    }
    const bearer =
      (r.headers.authorization || "").match(/^Bearer ([a-z0-9_-]+)$/i)?.[1] ||
      "";
    const t = digest(bearer);
    const x =
      bearer && !bearer.startsWith("alk_")
        ? (
            await q(
              "SELECT a.* FROM sessions s JOIN accounts a USING(username) WHERE s.token=$1 AND s.expires>now() AND a.enabled AND a.expires>now() AND (a.device_limit IS NULL OR s.device_id IS NOT NULL)",
              [t],
            )
          ).rows[0]
        : null;
    if (
      await v4.handle(db, {
        path: p,
        method: m,
        actor: x,
        bearer,
        read: () => body(r),
        send,
      })
    )
      return;
    if (!x) return send({ error: "سجل الدخول مجدداً" }, 401);
    if (p === "/api/logout" && m === "POST") {
      await q("DELETE FROM sessions WHERE token=$1", [t]);
      return send({ ok: true });
    }
    if (p === "/api/catalog" && m === "GET")
      return send(
        (await q("SELECT data FROM media ORDER BY data->>'added'")).rows.map(
          (z) => z.data,
        ),
      );
    if (!x.admin) return send({ error: "غير مصرح" }, 403);
    if (p === "/api/v4/xtream" && m === "POST")
      return send(await importXtream(db, await body(r)));
    if (p === "/api/accounts" && m === "GET")
      return send(
        (
          await q(
            "SELECT username,expires,enabled,phone,notes,device_limit,activated_at,activation_hours,reseller_id,issued_by FROM accounts WHERE NOT admin ORDER BY username",
          )
        ).rows,
      );
    if (p === "/api/v4/resellers" && m === "GET")
      return send((await q("SELECT * FROM v4_resellers ORDER BY name")).rows);
    if (p === "/api/v4/resellers" && m === "POST") {
      let b = await body(r);
      if (typeof b.name !== "string" || !b.name.trim() || b.name.length > 100)
        return send({ error: "اسم غير صالح" }, 400);
      await q("INSERT INTO v4_resellers(id,name) VALUES($1,$2)", [
        token(),
        b.name.trim(),
      ]);
      return send({ ok: true });
    }
    if (p === "/api/v4/points" && m === "POST") {
      let b = await body(r),
        d = Number(b.delta);
      if (!Number.isSafeInteger(d) || !d || Math.abs(d) > 100000)
        return send({ error: "رصيد غير صالح" }, 400);
      let z = await q(
        "WITH changed AS (UPDATE v4_resellers SET points=points+$2 WHERE id=$1 AND points+$2>=0 RETURNING id) INSERT INTO v4_ledger(reseller_id,delta) SELECT id,$2 FROM changed RETURNING id",
        [b.id, d],
      );
      return send({ ok: !!z.rowCount }, z.rowCount ? 200 : 400);
    }
    if (p === "/api/v4/ledger" && m === "GET")
      return send(
        (
          await q(
            "SELECT l.*,r.name FROM v4_ledger l JOIN v4_resellers r ON r.id=l.reseller_id ORDER BY l.id DESC LIMIT 500",
          )
        ).rows,
      );
    if (p === "/api/v4/plans" && m === "GET")
      return send((await q("SELECT * FROM v4_plans ORDER BY hours")).rows);
    if (p === "/api/v4/plans" && m === "POST") {
      let b = await body(r);
      if (
        !/^[a-z0-9_-]{1,32}$/.test(b.id) ||
        !Number.isInteger(b.hours) ||
        b.hours < 1 ||
        b.hours > 20000 ||
        !Number.isInteger(b.cost) ||
        b.cost < 0 ||
        b.cost > 100000
      )
        return send({ error: "باقة غير صالحة" }, 400);
      await q(
        "INSERT INTO v4_plans VALUES($1,$2,$3) ON CONFLICT(id) DO UPDATE SET hours=excluded.hours,cost=excluded.cost",
        [b.id, b.hours, b.cost],
      );
      return send({ ok: true });
    }
    if (p === "/api/v4/overview" && m === "GET") {
      let stats = (
        await q(
          "SELECT count(*) FILTER (WHERE enabled AND expires>now() AND NOT admin)::int AS active,count(*) FILTER (WHERE expires<=now() AND NOT admin)::int AS expired,count(*) FILTER (WHERE NOT enabled AND NOT admin)::int AS disabled FROM accounts",
        )
      ).rows[0];
      let sessions = (
        await q(
          "SELECT count(DISTINCT s.username)::int AS users FROM sessions s JOIN accounts a USING(username) WHERE s.expires>now() AND a.enabled AND a.expires>now() AND NOT a.admin",
        )
      ).rows[0];
      return send({
        ...stats,
        sessionUsers: sessions.users,
        uptimeSeconds: Math.floor(process.uptime()),
      });
    }
    if (p === "/api/v4/notes" && m === "POST") {
      let b = await body(r);
      if (
        typeof b.username !== "string" ||
        typeof b.phone !== "string" ||
        typeof b.notes !== "string" ||
        b.phone.length > 40 ||
        b.notes.length > 2000
      )
        return send({ error: "بيانات غير صالحة" }, 400);
      let result = await q(
        "UPDATE accounts SET phone=$2,notes=$3 WHERE username=$1 AND NOT admin",
        [b.username, b.phone, b.notes],
      );
      return send({ ok: result.rowCount === 1 }, result.rowCount ? 200 : 404);
    }
    if (p === "/api/accounts/manage" && m === "POST") {
      let b = await body(r);
      if (typeof b.username !== "string" || b.username === "admin")
        return send({ error: "حساب غير صالح" }, 400);
      if (b.action === "delete") {
        await q("DELETE FROM accounts WHERE username=$1 AND NOT admin", [
          b.username,
        ]);
        return send({ ok: true });
      }
      if (b.action === "toggle") {
        await q(
          "UPDATE accounts SET enabled=NOT enabled WHERE username=$1 AND NOT admin",
          [b.username],
        );
        await q(
          "DELETE FROM sessions WHERE username=$1 AND EXISTS(SELECT 1 FROM accounts WHERE username=$1 AND NOT admin)",
          [b.username],
        );
        return send({ ok: true });
      }
      if (b.action === "renew") {
        let days = Number(b.days);
        if (![1, 30, 90, 180, 365, 450].includes(days))
          return send({ error: "مدة غير صالحة" }, 400);
        await q(
          "UPDATE accounts SET activation_hours=CASE WHEN activation_hours IS NOT NULL AND activated_at IS NULL THEN activation_hours+$2::int*24 ELSE activation_hours END,expires=CASE WHEN activation_hours IS NOT NULL AND activated_at IS NULL THEN expires ELSE GREATEST(expires,now())+($2::int*interval '1 day') END WHERE username=$1 AND NOT admin",
          [b.username, days],
        );
        return send({ ok: true });
      }
      return send({ error: "عملية غير صالحة" }, 400);
    }
    if (p === "/api/accounts/batch" && m === "POST") {
      let b = await body(r),
        count = Number(b.count),
        hours = Number(b.hours);
      if (
        !Number.isInteger(count) ||
        count < 1 ||
        count > 200 ||
        ![6, 12, 24, 48, 720, 2160, 4320, 8760, 10800].includes(hours)
      )
        return send({ error: "تحقق من العدد والمدة" }, 400);
      let credentials = [],
        records = [];
      for (let i = 0; i < count; i++) {
        let username = "ALK" + crypto.randomBytes(8).toString("hex"),
          password = crypto.randomBytes(12).toString("hex");
        credentials.push({ username, password });
        records.push({ username, password: await v4.passwordHash(password) });
      }
      await q(
        "INSERT INTO accounts(username,password,expires) SELECT j->>'username',j->>'password',now()+($2::int*interval '1 hour') FROM jsonb_array_elements($1::jsonb) j",
        [JSON.stringify(records), hours],
      );
      return send(credentials);
    }
    if (p === "/api/accounts" && m === "POST") {
      let b = await body(r);
      if (
        !/^[\w.-]{3,64}$/.test(b.username) ||
        b.username === "admin" ||
        typeof b.password !== "string" ||
        b.password.length < 8 ||
        b.password.length > 256 ||
        !Number.isFinite(Date.parse(b.expires))
      )
        return send({ error: "تحقق من البيانات" }, 400);
      await q(
        "INSERT INTO accounts(username,password,expires,enabled) VALUES($1,$2,$3,$4) ON CONFLICT(username) DO UPDATE SET password=excluded.password,expires=excluded.expires,enabled=excluded.enabled,activation_hours=NULL WHERE NOT accounts.admin",
        [
          b.username,
          await v4.passwordHash(b.password),
          b.expires,
          b.enabled !== false,
        ],
      );
      await q("DELETE FROM sessions WHERE username=$1", [b.username]);
      return send({ ok: true });
    }
    if (p === "/api/media" && m === "POST") {
      let b = await body(r),
        list = Array.isArray(b) ? b : [b];
      if (list.length > 50000) return send({ error: "الحد 50000" }, 400);
      let rows = list
        .filter(
          (z) =>
            z &&
            typeof z.name === "string" &&
            z.name &&
            valid(z.url) &&
            types.includes(z.type),
        )
        .map((z) => {
          let id = crypto
            .createHash("sha256")
            .update(z.type + "|" + z.url)
            .digest("hex");
          return {
            id,
            name: String(z.name),
            url: z.url,
            logo: valid(z.logo) ? z.logo : "",
            group: String(z.group || "عام"),
            type: z.type,
            added: new Date().toISOString(),
          };
        });
      for (let i = 0; i < rows.length; i += 500) {
        let part = rows.slice(i, i + 500);
        await q(
          "INSERT INTO media SELECT j->>'id',j FROM jsonb_array_elements($1::jsonb) j ON CONFLICT(id) DO NOTHING",
          [JSON.stringify(part)],
        );
      }
      return send({ accepted: rows.length });
    }
    if (p.startsWith("/api/media/") && m === "DELETE") {
      await q("DELETE FROM media WHERE id=$1", [p.split("/").pop()]);
      return send({ ok: true });
    }
    return send({ error: "غير موجود" }, 404);
  } catch (e) {
    if (e instanceof SyntaxError || e.status)
      return send(
        { error: e.publicMessage || "بيانات الطلب غير صالحة" },
        e.status || 400,
      );
    console.error("Request failed:", e.code || e.name);
    return send({ error: "تعذر تنفيذ الطلب" }, 500);
  }
});
if (!process.env.DATABASE_URL) throw Error("DATABASE_URL is required");
init()
  .then(() => server.listen(process.env.PORT || 3000, "0.0.0.0"))
  .catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
