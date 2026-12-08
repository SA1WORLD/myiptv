const $ = (x) => document.getElementById(x);
let token = "",
  accounts = [],
  catalog = [],
  page = 0;
async function api(p, m = "GET", b) {
  let r = await fetch("/api/" + p, {
      method: m,
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      body: b === undefined ? undefined : JSON.stringify(b),
    }),
    j = await r.json();
  if (!r.ok) throw Error(j.error);
  return j;
}
function run(fn) {
  return async (e) => {
    e?.preventDefault();
    try {
      await fn();
      $("status").textContent = "تم بنجاح";
    } catch (e) {
      $("status").textContent = e.message;
    }
  };
}
function show(id) {
  for (let s of document.querySelectorAll("#panel section"))
    s.hidden = s.id !== id;
}
function row(parent, text, actions) {
  let d = document.createElement("p");
  let span = document.createElement("span");
  span.textContent = text;
  d.append(span);
  for (let [label, fn] of actions) {
    let b = document.createElement("button");
    b.textContent = label;
    b.onclick = run(fn);
    d.append(b);
  }
  parent.append(d);
}
function render() {
  let active = accounts.filter(
    (x) => x.enabled && new Date(x.expires) > new Date(),
  ).length;
  let metrics = [
    ["العملاء", accounts.length],
    ["نشط", active],
    ["منتهي", accounts.filter((x) => new Date(x.expires) <= new Date()).length],
    ["موقوف", accounts.filter((x) => !x.enabled).length],
    ...["البث المباشر", "أفلام", "مسلسلات"].map((t) => [
      t,
      catalog.filter((x) => x.type === t).length,
    ]),
  ];
  $("stats").replaceChildren();
  for (let [label, n] of metrics) {
    let d = document.createElement("div");
    d.className = "metric";
    let b = document.createElement("b");
    b.textContent = n;
    d.append(b, label);
    $("stats").append(d);
  }
  $("accounts").replaceChildren();
  for (let x of accounts.filter(
    (x) =>
      x.username
        .toLowerCase()
        .includes($("accountSearch").value.toLowerCase()) &&
      (!$("accountFilter").value ||
        $("accountFilter").value === accountState(x)),
  ))
    row(
      $("accounts"),
      x.username +
        " | " +
        new Date(x.expires).toLocaleDateString("ar-SA", {
          calendar: "gregory",
        }) +
        " | " +
        accountLabels[accountState(x)],
      [
        [
          x.reseller_id ? "حساب موزع" : "الأجهزة",
          async () => {
            if (x.reseller_id) return;
            const value = prompt(
              "حد الأجهزة من 1 إلى 20. اتركه فارغاً لإلغاء الحد. سيُسجّل خروج الجلسات الحالية.",
              x.device_limit ?? "",
            );
            if (value === null) return;
            await api("v4/devices", "POST", {
              username: x.username,
              limit: value.trim() === "" ? null : Number(value),
            });
            await refresh();
          },
        ],
        [
          "تعديل / تجديد",
          () => {
            $("notesUser").value = x.username;
            $("phone").value = x.phone || "";
            $("notes").value = x.notes || "";
            $("username").value = x.username;
            $("expires").value = new Date(x.expires).toISOString().slice(0, 10);
            $("enabled").checked = x.enabled;
            $("accountHint").textContent = "أدخل كلمة مرور جديدة لحفظ التعديل";
            $("password").focus();
          },
        ],
        [
          "تجديد 30 يوم",
          async () => {
            if (confirm("تجديد الاشتراك؟")) {
              await api("accounts/manage", "POST", {
                username: x.username,
                action: "renew",
                days: 30,
              });
              await refresh();
            }
          },
        ],
        [
          x.enabled ? "إيقاف" : "تفعيل",
          async () => {
            await api("accounts/manage", "POST", {
              username: x.username,
              action: "toggle",
            });
            await refresh();
          },
        ],
        [
          "حذف",
          async () => {
            if (confirm("حذف حساب " + x.username + " نهائياً؟")) {
              await api("accounts/manage", "POST", {
                username: x.username,
                action: "delete",
              });
              await refresh();
            }
          },
        ],
      ],
    );
  let term = $("catalogSearch").value.toLowerCase(),
    list = catalog.filter(
      (x) =>
        (!$("filter").value || x.type === $("filter").value) &&
        (x.name + " " + x.group).toLowerCase().includes(term),
    );
  page = Math.max(0, Math.min(page, Math.ceil(list.length / 50) - 1));
  $("catalog").replaceChildren();
  for (let x of list.slice(page * 50, page * 50 + 50))
    row($("catalog"), x.name + " | " + x.type + " | " + x.group, [
      [
        "حذف",
        async () => {
          if (confirm("حذف المحتوى؟")) {
            await api("media/" + x.id, "DELETE");
            await refresh();
          }
        },
      ],
    ]);
  $("page").textContent =
    page + 1 + " / " + Math.max(1, Math.ceil(list.length / 50));
}
async function refresh() {
  [accounts, catalog] = await Promise.all([api("accounts"), api("catalog")]);
  render();
  let v = await api("v4/overview");
  $("serverMetrics").textContent =
    "جلسات تسجيل دخول صالحة: " +
    v.sessionUsers +
    " | مدة تشغيل السيرفر: " +
    Math.floor(v.uptimeSeconds / 60) +
    " دقيقة";
}
$("login").onsubmit = run(async () => {
  let x = await api("login", "POST", {
    username: $("user").value,
    password: $("pass").value,
  });
  if (!x.admin && !x.reseller) {
    await fetch("/api/logout", {
      method: "POST",
      headers: { Authorization: "Bearer " + x.token },
    });
    throw Error("حساب إدارة أو موزع مطلوب");
  }
  token = x.token;
  $("pass").value = "";
  $("login").hidden = true;
  $("panel").hidden = false;
  if (x.reseller) {
    for (const button of document.querySelectorAll("[data-page]"))
      button.hidden = true;
    show("resellerHome");
    await refreshReseller();
  } else {
    show("dashboard");
    await refresh();
  }
});
$("logout").onclick = $("signout").onclick = run(async () => {
  await api("logout", "POST");
  location.reload();
});
for (let b of document.querySelectorAll("[data-page]"))
  b.onclick = () => show(b.dataset.page);
$("accountSearch").oninput = render;
$("catalogSearch").oninput = () => {
  page = 0;
  render();
};
$("filter").onchange = () => {
  page = 0;
  render();
};
$("prev").onclick = () => {
  page--;
  render();
};
$("next").onclick = () => {
  page++;
  render();
};
$("plan").onchange = () => {
  if ($("plan").value) {
    let d = new Date();
    d.setDate(d.getDate() + Number($("plan").value));
    $("expires").value = d.toISOString().slice(0, 10);
  }
};
$("account").onsubmit = run(async () => {
  await api("accounts", "POST", {
    username: $("username").value,
    password: $("password").value,
    expires: $("expires").value + "T23:59:59+03:00",
    enabled: $("enabled").checked,
  });
  $("password").value = "";
  await refresh();
});
$("media").onsubmit = run(async () => {
  await api(
    "media",
    "POST",
    Object.fromEntries(
      ["name", "url", "logo", "group", "type"].map((k) => [k, $(k).value]),
    ),
  );
  await refresh();
});
$("file").onchange = run(async () => {
  let list = [],
    meta;
  for (let l of (await $("file").files[0].text()).split(/\r?\n/)) {
    l = l.trim();
    if (l.startsWith("#EXTINF:")) {
      let attr = (k) => l.match(new RegExp(k + '="([^"]*)"'))?.[1] || "";
      meta = {
        name: l.slice(l.lastIndexOf(",") + 1),
        logo: attr("tvg-logo"),
        group: attr("group-title"),
        type: $("importType").value,
      };
    } else if (meta && /^https?:\/\//i.test(l)) {
      list.push({ ...meta, url: l });
      meta = null;
    }
  }
  $("progress").value = 0;
  for (let i = 0; i < list.length; i += 500) {
    await api("media", "POST", list.slice(i, i + 500));
    $("progress").value = Math.min(100, ((i + 500) / list.length) * 100);
  }
  await refresh();
});
$("accountFilter").onchange = render;
$("theme").onclick = () => {
  document.body.classList.toggle("light");
  localStorage.setItem(
    "adminTheme",
    document.body.classList.contains("light") ? "light" : "dark",
  );
};
if (localStorage.getItem("adminTheme") === "light")
  document.body.classList.add("light");

$("batchForm").onsubmit = run(async () => {
  let count = Number($("batchCount").value);
  if (!confirm("إنشاء " + count + " اشتراك؟")) return;
  let rows = await api("accounts/batch", "POST", {
    count,
    hours: Number($("batchHours").value),
  });
  $("batchResult").value = rows
    .map((x) => x.username + " / " + x.password)
    .join("\n");
  await refresh();
});

$("notesForm").onsubmit = run(async () => {
  await api("v4/notes", "POST", {
    username: $("notesUser").value,
    phone: $("phone").value,
    notes: $("notes").value,
  });
  await refresh();
});

async function loadResellers() {
  let [rs, ps, ls] = await Promise.all([
    api("v4/resellers"),
    api("v4/plans"),
    api("v4/ledger"),
  ]);
  for (let id of ["resellerList", "planList", "ledgerList"])
    $(id).replaceChildren();
  for (let r of rs)
    row($("resellerList"), r.name + " | " + r.points + " نقطة", [
      [
        "إنشاء دخول",
        async () => {
          const username = prompt("اسم مستخدم الموزع");
          if (username === null) return;
          const password = Array.from(
            crypto.getRandomValues(new Uint8Array(16)),
            (v) => v.toString(16).padStart(2, "0"),
          ).join("");
          await api("v4/reseller-login", "POST", {
            id: r.id,
            username,
            password,
          });
          $("batchResult").value = username + " / " + password;
          show("batch");
        },
      ],
      [
        "تعديل الرصيد",
        async () => {
          let v = prompt("عدد النقاط المضافة أو المخصومة");
          if (v === null) return;
          await api("v4/points", "POST", { id: r.id, delta: Number(v) });
          await loadResellers();
        },
      ],
      [
        "إصدار اشتراك",
        async () => {
          let id = prompt("رمز الباقة: " + ps.map((p) => p.id).join(", "));
          if (id === null) return;
          if (!ps.some((p) => p.id === id)) throw Error("باقة غير موجودة");
          if (!confirm("خصم نقاط الباقة وإصدار اشتراك؟")) return;
          let a = await api("v4/issue", "POST", {
            resellerId: r.id,
            planId: id,
            firstUse: confirm("بدء مدة الاشتراك عند أول دخول؟"),
          });
          $("batchResult").value = a.username + " / " + a.password;
          show("batch");
          await loadResellers();
          await refresh();
        },
      ],
    ]);
  for (let p of ps)
    row($("planList"), p.id + " | " + p.hours + " ساعة | " + p.cost + " نقطة", [
      [
        "تعديل",
        () => {
          $("planId").value = p.id;
          $("planHours").value = p.hours;
          $("planCost").value = p.cost;
        },
      ],
    ]);
  for (let l of ls)
    row(
      $("ledgerList"),
      l.name +
        " | " +
        l.delta +
        " | " +
        new Date(l.created).toLocaleString("ar-SA"),
      [],
    );
}
$("reloadResellers").onclick = run(loadResellers);
document.querySelector('[data-page="resellers"]').onclick = run(async () => {
  show("resellers");
  await loadResellers();
});
$("resellerForm").onsubmit = run(async () => {
  await api("v4/resellers", "POST", { name: $("resellerName").value });
  $("resellerName").value = "";
  await loadResellers();
});
$("planForm").onsubmit = run(async () => {
  await api("v4/plans", "POST", {
    id: $("planId").value,
    hours: Number($("planHours").value),
    cost: Number($("planCost").value),
  });
  await loadResellers();
});

const accountLabels = {
  active: "نشط",
  pending: "بانتظار التفعيل",
  expired: "منتهي",
  disabled: "موقوف",
};
function accountState(account) {
  if (!account.enabled) return "disabled";
  if (account.activation_hours && !account.activated_at) return "pending";
  return new Date(account.expires) <= new Date() ? "expired" : "active";
}

async function refreshReseller() {
  const { reseller, plans, accounts, ledger } = await api("v4/reseller");
  $("resellerHeading").textContent =
    reseller.name + " | " + reseller.points + " نقطة";
  $("resellerPlan").replaceChildren(
    ...plans.map(
      (plan) =>
        new Option(
          plan.id + " · " + plan.hours + " ساعة · " + plan.cost + " نقطة",
          plan.id,
        ),
    ),
  );
  $("ownedAccounts").replaceChildren();
  $("ownedLedger").replaceChildren();
  for (const account of accounts)
    row(
      $("ownedAccounts"),
      account.username + " | " + accountLabels[accountState(account)],
      [],
    );
  for (const entry of ledger)
    row(
      $("ownedLedger"),
      entry.delta +
        " نقطة | " +
        new Date(entry.created).toLocaleString("ar-SA"),
      [],
    );
}

$("resellerIssueForm").onsubmit = run(async () => {
  $("issuedCredentials").textContent = "";
  const issued = await api("v4/issue", "POST", {
    planId: $("resellerPlan").value,
    deviceLimit: Number($("deviceLimit").value),
    firstUse: $("firstUse").checked,
  });
  $("issuedCredentials").textContent =
    issued.username + " / " + issued.password;
  await refreshReseller();
});

async function refreshOperations() {
  const [report, keys] = await Promise.all([api("v4/report"), api("v4/keys")]);
  $("report").textContent = Object.entries({
    ...accountLabels,
    expiring: "تنتهي خلال 7 أيام",
  })
    .map(([key, label]) => label + " " + report[key])
    .join(" | ");
  $("expiryAlerts").replaceChildren();
  for (const account of report.expiringAccounts) {
    row(
      $("expiryAlerts"),
      account.username +
        " | " +
        new Date(account.expires).toLocaleString("ar-SA"),
      [],
    );
  }
  $("apiKeys").replaceChildren();
  for (const key of keys)
    row(
      $("apiKeys"),
      key.name +
        " | " +
        key.scope +
        " | " +
        new Date(key.expires).toLocaleDateString("ar-SA"),
      [
        [
          "إلغاء المفتاح",
          async () => {
            if (!confirm("إلغاء مفتاح API؟")) return;
            await api("v4/keys", "DELETE", { id: key.id });
            $("keySecret").textContent = "";
            await refreshOperations();
          },
        ],
      ],
    );
}

document.querySelector('[data-page="operations"]').onclick = run(async () => {
  show("operations");
  await refreshOperations();
});

$("apiKeyForm").onsubmit = run(async () => {
  const key = await api("v4/keys", "POST", {
    name: $("apiKeyName").value,
    scope: $("apiScope").value,
  });
  $("keySecret").textContent = key.key;
  $("apiKeyForm").reset();
  await refreshOperations();
});

$("xtreamForm").onsubmit = run(async () => {
  const password = $("xtreamPass").value;
  $("xtreamPass").value = "";
  const { accepted } = await api("v4/xtream", "POST", {
    username: $("xtreamUser").value,
    password,
    kind: $("xtreamKind").value,
    seriesId: $("xtreamSeries").value,
  });
  await refresh();
  alert("تمت إضافة " + accepted + " عنصر");
});
