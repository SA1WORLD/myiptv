"use strict";

const { createHash } = require("node:crypto");
const { isIP } = require("node:net");

const modes = {
  live: { action: "get_live_streams", type: "البث المباشر" },
  movie: { action: "get_vod_streams", type: "أفلام" },
  series: { action: "get_series_info", type: "مسلسلات" },
};

function failure(message, status = 400) {
  return Object.assign(new Error(message), { status, publicMessage: message });
}

async function importXtream(db, input) {
  let origin;
  try {
    origin = new URL(process.env.XTREAM_ORIGIN);
    if (
      origin.protocol !== "https:" ||
      origin.username ||
      origin.password ||
      origin.pathname !== "/" ||
      origin.search ||
      origin.hash ||
      !origin.hostname.includes(".") ||
      isIP(origin.hostname) ||
      /\.(local|localhost|internal)$/.test(origin.hostname)
    )
      throw new Error();
  } catch {
    throw failure("اضبط XTREAM_ORIGIN على نطاق HTTPS موثوق للمزود", 503);
  }
  const { username, password, kind, seriesId } = input;
  const mode = Object.hasOwn(modes, kind) && modes[kind];
  if (
    !mode ||
    typeof username !== "string" ||
    typeof password !== "string" ||
    !/^[A-Za-z0-9_.~-]{1,128}$/.test(username) ||
    !/^[A-Za-z0-9_.~-]{1,128}$/.test(password) ||
    username === "." ||
    username === ".." ||
    password === "." ||
    password === ".." ||
    (kind === "series" && !/^\d{1,15}$/.test(seriesId))
  )
    throw failure("بيانات Xtream غير صالحة");

  const api = new URL("/player_api.php", origin);
  api.search = new URLSearchParams({ username, password, action: mode.action });
  if (kind === "series") api.searchParams.set("series_id", seriesId);
  let data;
  try {
    const response = await fetch(api, {
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok || !response.body) throw new Error();
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > 10_000_000) throw new Error();
      chunks.push(chunk);
    }
    data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw failure("تعذر قراءة قائمة Xtream من المزود", 502);
  }
  const records =
    kind === "series" && data?.episodes
      ? Object.values(data.episodes).flat()
      : data;
  if (!Array.isArray(records) || records.length > 10000)
    throw failure("قائمة Xtream غير صالحة أو تتجاوز 10000 عنصر", 502);
  const rows = [];
  for (const record of records) {
    const id = String(kind === "series" ? record?.id : record?.stream_id);
    const ext = kind === "live" ? "m3u8" : record?.container_extension;
    if (
      !/^\d{1,15}$/.test(id) ||
      typeof ext !== "string" ||
      !/^[a-z0-9]{1,8}$/i.test(ext)
    )
      continue;
    const url = new URL(`/${kind}/${username}/${password}/${id}.${ext}`, origin)
      .href;
    const mediaId = createHash("sha256")
      .update(mode.type + "|" + url)
      .digest("hex");
    rows.push({
      id: mediaId,
      url,
      type: mode.type,
      name: String(record.title || record.name || id).slice(0, 200),
      group: String(data?.info?.name || "Xtream").slice(0, 100),
      logo: "",
      added: new Date().toISOString(),
    });
  }
  const result = await db.query(
    "INSERT INTO media(id,data) SELECT j->>'id',j FROM jsonb_array_elements($1::jsonb) j ON CONFLICT DO NOTHING",
    [JSON.stringify(rows)],
  );
  return { accepted: result.rowCount };
}

module.exports = { importXtream };
