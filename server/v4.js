"use strict";

const crypto = require("node:crypto");
const { promisify } = require("node:util");
const scrypt = promisify(crypto.scrypt);
const random = () => crypto.randomBytes(32).toString("hex");
const digest = (value) =>
  crypto.createHash("sha256").update(value).digest("hex");

async function passwordHash(
  password,
  salt = crypto.randomBytes(16).toString("hex"),
) {
  return salt + ":" + (await scrypt(password, salt, 64)).toString("hex");
}

async function passwordMatches(password, stored) {
  const expected = await passwordHash(
    password,
    stored?.split(":")[0] || "00000000000000000000000000000000",
  );
  return (
    typeof stored === "string" &&
    expected.length === stored.length &&
    crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(stored))
  );
}

async function migrate(db) {
  await db.query(`
    ALTER TABLE accounts ADD COLUMN IF NOT EXISTS reseller_id text REFERENCES v4_resellers(id);
    ALTER TABLE accounts ADD COLUMN IF NOT EXISTS issued_by text REFERENCES v4_resellers(id);
    ALTER TABLE accounts ADD COLUMN IF NOT EXISTS activation_hours integer;
    ALTER TABLE accounts ADD COLUMN IF NOT EXISTS activated_at timestamptz;
    ALTER TABLE accounts ADD COLUMN IF NOT EXISTS device_limit integer;
    ALTER TABLE sessions ADD COLUMN IF NOT EXISTS device_id text;
    CREATE INDEX IF NOT EXISTS v4_sessions_user_device ON sessions(username, device_id);
    CREATE TABLE IF NOT EXISTS v4_api_keys(
      id text PRIMARY KEY, secret_hash text UNIQUE NOT NULL, name text NOT NULL,
      scope text NOT NULL CHECK(scope IN ('reports:read','catalog:read')),
      created timestamptz NOT NULL DEFAULT now(), expires timestamptz NOT NULL
    );
  `);
}

async function transaction(db, operation) {
  const connection = await db.connect();
  try {
    await connection.query("BEGIN");
    const result = await operation(connection);
    await connection.query("COMMIT");
    return result;
  } catch (error) {
    await connection.query("ROLLBACK");
    throw error;
  } finally {
    connection.release();
  }
}

async function login(db, input) {
  const { username, password, deviceId } = input;
  if (
    typeof username !== "string" ||
    username.length > 64 ||
    typeof password !== "string" ||
    password.length > 256 ||
    (deviceId !== undefined && !/^[a-f0-9-]{36}$/i.test(deviceId))
  )
    return null;
  const initial = (
    await db.query("SELECT password FROM accounts WHERE username=$1", [
      username,
    ])
  ).rows[0];
  if (!(await passwordMatches(password, initial?.password))) return null;
  return transaction(db, async (connection) => {
    const {
      rows: [account],
    } = await connection.query(
      "SELECT *, expires>now() AS current FROM accounts WHERE username=$1 FOR UPDATE",
      [username],
    );
    if (
      !account?.enabled ||
      account.password !== initial.password ||
      (!account.current && !(account.activation_hours && !account.activated_at))
    )
      return null;
    if (account.device_limit && !deviceId)
      return { error: "حدّث تطبيق Windows لتسجيل هذا الجهاز", status: 400 };
    if (deviceId) {
      const deviceHash = digest(deviceId);
      await connection.query(
        "DELETE FROM sessions WHERE username=$1 AND (device_id=$2 OR expires<=now())",
        [username, deviceHash],
      );
      const {
        rows: [usage],
      } = await connection.query(
        "SELECT count(DISTINCT device_id)::int AS count FROM sessions WHERE username=$1 AND expires>now()",
        [username],
      );
      if (account.device_limit && usage.count >= account.device_limit) {
        return { error: "وصل الاشتراك إلى الحد الأقصى للأجهزة", status: 409 };
      }
    }
    if (account.activation_hours && !account.activated_at) {
      const {
        rows: [updated],
      } = await connection.query(
        "UPDATE accounts SET activated_at=now(), expires=now()+activation_hours*interval '1 hour' WHERE username=$1 RETURNING expires",
        [username],
      );
      account.expires = updated.expires;
    }
    const token = random();
    await connection.query(
      "INSERT INTO sessions(token,username,expires,device_id) VALUES($1,$2,now()+interval '12 hours',$3)",
      [digest(token), username, deviceId ? digest(deviceId) : null],
    );
    return {
      token,
      username,
      expires: account.expires,
      admin: account.admin,
      reseller: Boolean(account.reseller_id),
    };
  });
}

async function issue(db, actor, input) {
  const reseller = actor.admin ? input.resellerId : actor.reseller_id;
  if (typeof reseller !== "string" || typeof input.planId !== "string")
    return null;
  const deviceLimit = input.deviceLimit ?? 1;
  if (!Number.isInteger(deviceLimit) || deviceLimit < 1 || deviceLimit > 20)
    return null;
  const username = "ALK" + crypto.randomBytes(8).toString("hex");
  const password = crypto.randomBytes(12).toString("hex");
  const { rowCount } = await db.query(
    `
    WITH plan AS (SELECT hours,cost FROM v4_plans WHERE id=$2),
    debit AS (
      UPDATE v4_resellers r SET points=r.points-plan.cost FROM plan
      WHERE r.id=$1 AND r.points>=plan.cost RETURNING r.id,plan.hours,plan.cost
    ), issued AS (
      INSERT INTO accounts(username,password,expires,issued_by,activation_hours,device_limit)
      SELECT $3,$4,CASE WHEN $5 THEN now() ELSE now()+hours*interval '1 hour' END,
             id,CASE WHEN $5 THEN hours END,$6 FROM debit RETURNING username
    ), ledger AS (
      INSERT INTO v4_ledger(reseller_id,delta) SELECT id,-cost FROM debit
    ) SELECT username FROM issued
  `,
    [
      reseller,
      input.planId,
      username,
      await passwordHash(password),
      input.firstUse === true,
      deviceLimit,
    ],
  );
  return rowCount ? { username, password } : null;
}

async function report(db) {
  const {
    rows: [totals],
  } = await db.query(`
    SELECT count(*) FILTER(WHERE enabled AND expires>now())::int AS active,
      count(*) FILTER(WHERE enabled AND activation_hours IS NOT NULL AND activated_at IS NULL)::int AS pending,
      count(*) FILTER(WHERE enabled AND expires<=now() AND (activation_hours IS NULL OR activated_at IS NOT NULL))::int AS expired,
      count(*) FILTER(WHERE NOT enabled)::int AS disabled,
      count(*) FILTER(WHERE enabled AND expires BETWEEN now() AND now()+interval '7 days')::int AS expiring
    FROM accounts WHERE NOT admin AND reseller_id IS NULL
  `);
  const { rows: expiring } = await db.query(`
    SELECT username,expires FROM accounts WHERE enabled AND NOT admin AND reseller_id IS NULL
    AND expires BETWEEN now() AND now()+interval '7 days' ORDER BY expires LIMIT 200
  `);
  return { ...totals, expiringAccounts: expiring };
}

async function handle(db, { path, method, actor, bearer, read, send }) {
  if (bearer.startsWith("alk_")) {
    const {
      rows: [key],
    } = await db.query(
      "SELECT scope FROM v4_api_keys WHERE secret_hash=$1 AND expires>now()",
      [digest(bearer)],
    );
    if (!key) return send({ error: "مفتاح غير صالح" }, 401);
    if (
      method === "GET" &&
      path === "/api/v4/report" &&
      key.scope === "reports:read"
    )
      return send(await report(db));
    if (
      method === "GET" &&
      path === "/api/catalog" &&
      key.scope === "catalog:read"
    ) {
      return send(
        (
          await db.query("SELECT data FROM media ORDER BY data->>'added'")
        ).rows.map((row) => row.data),
      );
    }
    return send({ error: "غير مصرح" }, 403);
  }

  if (!actor) return;
  if (
    path === "/api/v4/issue" &&
    method === "POST" &&
    (actor.admin || actor.reseller_id)
  ) {
    const result = await issue(db, actor, await read());
    return result
      ? send(result)
      : send({ error: "رصيد غير كاف أو بيانات الباقة غير صالحة" }, 400);
  }
  if (actor.reseller_id) {
    if (path === "/api/v4/reseller" && method === "GET") {
      const id = actor.reseller_id;
      const [details, plans, accounts, ledger] = await Promise.all([
        db.query("SELECT name,points FROM v4_resellers WHERE id=$1", [id]),
        db.query("SELECT * FROM v4_plans ORDER BY hours"),
        db.query(
          "SELECT username,expires,activation_hours,activated_at,enabled FROM accounts WHERE issued_by=$1 ORDER BY username",
          [id],
        ),
        db.query(
          "SELECT id,delta,created FROM v4_ledger WHERE reseller_id=$1 ORDER BY id DESC LIMIT 500",
          [id],
        ),
      ]);
      return send({
        reseller: details.rows[0],
        plans: plans.rows,
        accounts: accounts.rows,
        ledger: ledger.rows,
      });
    }
    if (path !== "/api/logout") return send({ error: "غير مصرح" }, 403);
  }
  if (!actor.admin) return;

  if (path === "/api/v4/reseller-login" && method === "POST") {
    const { id, username, password } = await read();
    if (
      typeof id !== "string" ||
      typeof username !== "string" ||
      !/^[\w.-]{3,64}$/.test(username) ||
      typeof password !== "string" ||
      password.length < 16 ||
      password.length > 256
    ) {
      return send({ error: "بيانات دخول الموزع غير صالحة" }, 400);
    }
    const { rowCount } = await db.query(
      `
      INSERT INTO accounts(username,password,expires,reseller_id)
      SELECT $2,$3,'2099-01-01',id FROM v4_resellers WHERE id=$1
      ON CONFLICT DO NOTHING
    `,
      [id, username, await passwordHash(password)],
    );
    return send({ ok: Boolean(rowCount) }, rowCount ? 201 : 409);
  }
  if (path === "/api/v4/devices" && method === "POST") {
    const { username, limit, revoke } = await read();
    if (
      typeof username !== "string" ||
      (limit !== undefined &&
        limit !== null &&
        (!Number.isInteger(limit) || limit < 1 || limit > 20)) ||
      (limit === undefined && revoke !== true)
    ) {
      return send({ error: "إعداد أجهزة غير صالح" }, 400);
    }
    const changed = await transaction(db, async (connection) => {
      const found = await connection.query(
        "SELECT username FROM accounts WHERE username=$1 AND NOT admin AND reseller_id IS NULL FOR UPDATE",
        [username],
      );
      if (!found.rowCount) return false;
      if (limit !== undefined)
        await connection.query(
          "UPDATE accounts SET device_limit=$2 WHERE username=$1",
          [username, limit],
        );
      await connection.query("DELETE FROM sessions WHERE username=$1", [
        username,
      ]);
      return true;
    });
    return send({ ok: changed }, changed ? 200 : 404);
  }
  if (path === "/api/v4/report" && method === "GET")
    return send(await report(db));
  if (path === "/api/v4/keys") {
    if (method === "GET")
      return send(
        (
          await db.query(
            "SELECT id,name,scope,created,expires FROM v4_api_keys ORDER BY created DESC",
          )
        ).rows,
      );
    const { id, name, scope } = await read();
    if (method === "DELETE") {
      await db.query("DELETE FROM v4_api_keys WHERE id=$1", [id]);
      return send({ ok: true });
    }
    if (method !== "POST") return send({ error: "عملية غير صالحة" }, 405);
    if (
      typeof name !== "string" ||
      !name.trim() ||
      name.length > 100 ||
      !["reports:read", "catalog:read"].includes(scope)
    ) {
      return send({ error: "بيانات المفتاح غير صالحة" }, 400);
    }
    const key = "alk_" + random();
    const {
      rows: [created],
    } = await db.query(
      "INSERT INTO v4_api_keys(id,secret_hash,name,scope,expires) VALUES($1,$2,$3,$4,now()+interval '90 days') RETURNING id,expires",
      [crypto.randomUUID(), digest(key), name.trim(), scope],
    );
    return send({ ...created, key }, 201);
  }
}

module.exports = { migrate, login, handle, passwordHash };
