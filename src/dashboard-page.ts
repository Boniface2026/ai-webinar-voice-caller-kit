export const DASHBOARD_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Webinar caller dashboard</title>
  <style>
    :root { --bg:#0f1419; --card:#1a222c; --line:#2b3846; --text:#eef3f8; --muted:#9aabbc; --accent:#4ea1ff; --good:#3ecf8e; --warn:#f5c451; --bad:#ff6b6b; }
    * { box-sizing: border-box; }
    body { margin:0; font-family: ui-sans-serif, system-ui, sans-serif; background:var(--bg); color:var(--text); }
    header, main { max-width: 1100px; margin: 0 auto; padding: 16px; }
    h1 { font-size: 1.3rem; margin: 0 0 4px; }
    .muted { color: var(--muted); font-size: 0.92rem; }
    .card { background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 14px; margin: 12px 0; }
    .grid { display:grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 10px; }
    .stat { background:#121920; border-radius: 10px; padding: 10px; }
    .stat b { display:block; font-size: 1.25rem; margin-top: 4px; }
    label { display:block; font-size: 0.8rem; color: var(--muted); margin-bottom: 4px; }
    input, select, button, textarea { width: 100%; padding: 10px; border-radius: 8px; border: 1px solid var(--line); background:#121920; color: var(--text); }
    button { background: var(--accent); color: #041018; font-weight: 700; cursor: pointer; border: 0; }
    button.secondary { background: #2b3846; color: var(--text); }
    .row { display:grid; grid-template-columns: 1fr; gap: 10px; }
    .table-wrap { overflow-x: auto; -webkit-overflow-scrolling: touch; }
    table { width: 100%; border-collapse: collapse; font-size: 0.88rem; min-width: 520px; }
    th, td { text-align: left; padding: 8px 6px; border-bottom: 1px solid var(--line); vertical-align: top; }
    .pill { display:inline-block; padding: 2px 8px; border-radius: 999px; font-size: 0.75rem; background:#243140; }
    .hidden { display:none; }
    .error { color: var(--bad); }
    details { margin-top: 6px; }
    @media (min-width: 720px) { .row { grid-template-columns: repeat(4, 1fr); } }
  </style>
</head>
<body>
  <header>
    <h1>Webinar caller dashboard</h1>
    <p class="muted" id="subtitle">Track registrants, calls, attendance, cost, and opt-outs.</p>
  </header>
  <main>
    <section class="card" id="loginCard">
      <h2>Sign in</h2>
      <p class="muted">Enter the dashboard password (ADMIN_TOKEN).</p>
      <label for="password">Password</label>
      <input id="password" type="password" autocomplete="current-password" />
      <p class="error hidden" id="loginError"></p>
      <p><button id="loginBtn">Open dashboard</button></p>
    </section>

    <section id="app" class="hidden">
      <div class="card">
        <div class="row">
          <div><label for="from">From date</label><input id="from" type="date" /></div>
          <div><label for="to">To date</label><input id="to" type="date" /></div>
          <div><label for="sessionId">Webinar session</label><select id="sessionId"><option value="">All sessions</option></select></div>
          <div><label>&nbsp;</label><button id="refreshBtn">Apply filters</button></div>
        </div>
        <p class="muted" id="statusLine"></p>
      </div>

      <div class="card">
        <div class="grid" id="stats"></div>
      </div>

      <div class="card">
        <h2>Upcoming scheduled calls</h2>
        <div id="upcoming"></div>
      </div>

      <div class="card">
        <h2>Calls</h2>
        <p><button class="secondary" id="exportCalls">Export calls CSV</button></p>
        <div id="calls"></div>
      </div>

      <div class="card">
        <h2>Leads and call history</h2>
        <p><button class="secondary" id="exportLeads">Export registrants CSV</button></p>
        <div id="leads"></div>
      </div>

      <div class="card">
        <h2>Do-not-call list</h2>
        <div class="row">
          <div><label for="dncPhone">Phone</label><input id="dncPhone" placeholder="+15555550100" /></div>
          <div><label for="dncReason">Reason</label><input id="dncReason" placeholder="Requested by phone" /></div>
          <div><label>&nbsp;</label><button id="addDnc">Add number</button></div>
          <div><label>&nbsp;</label><button class="secondary" id="exportDnc">Export DNC CSV</button></div>
        </div>
        <div id="dnc"></div>
      </div>

      <div class="card">
        <h2>Import</h2>
        <p class="muted">Paste CSV for registrants or attendance. Only rows with voice consent are called.</p>
        <label for="csvKind">Import type</label>
        <select id="csvKind"><option value="registrants">Registrants</option><option value="attendance">Attendance</option></select>
        <label for="csvText">CSV</label>
        <textarea id="csvText" rows="6" placeholder="first_name,last_name,email,phone,voice_consent,session_id"></textarea>
        <p><button id="importBtn">Import CSV</button></p>
        <p class="muted" id="importResult"></p>
      </div>
    </section>
  </main>
  <script>
    const $ = (id) => document.getElementById(id);
    const tokenKey = "dashboardToken";
    function authHeaders() {
      const token = sessionStorage.getItem(tokenKey) || "";
      return token ? { Authorization: "Bearer " + token } : {};
    }
    function qs() {
      const p = new URLSearchParams();
      if ($("from").value) p.set("from", $("from").value);
      if ($("to").value) p.set("to", $("to").value);
      if ($("sessionId").value) p.set("sessionId", $("sessionId").value);
      return p.toString();
    }
    async function api(path, opts) {
      const res = await fetch(path, Object.assign({ credentials: "include", headers: Object.assign({ "Content-Type": "application/json" }, authHeaders()) }, opts || {}));
      if (res.status === 401) throw new Error("unauthorized");
      const ct = res.headers.get("content-type") || "";
      if (ct.includes("application/json")) return res.json();
      return res.text();
    }
    function money(n) { return "$" + Number(n || 0).toFixed(2); }
    function table(headers, rows) {
      if (!rows.length) return "<p class='muted'>None yet.</p>";
      return "<div class='table-wrap'><table><thead><tr>" + headers.map(h => "<th>" + h + "</th>").join("") + "</tr></thead><tbody>" +
        rows.map(r => "<tr>" + r.map(c => "<td>" + c + "</td>").join("") + "</tr>").join("") + "</tbody></table></div>";
    }
    async function load() {
      const query = qs();
      const overview = await api("/api/dashboard/overview?" + query);
      $("subtitle").textContent = (overview.config.webinarName || "Webinar") + " · " + (overview.config.businessName || "");
      $("statusLine").textContent = "Live: " + overview.status.live + " · Auto calls: " + overview.status.autoCalls +
        " · Test lock: " + overview.status.testMode + " · Go-live: " + overview.status.goLive +
        " · Twilio balance: " + (overview.balance.usd == null ? "unknown" : money(overview.balance.usd)) +
        " · Last cron: " + (overview.status.lastCronAt || "never");
      const s = overview.stats;
      $("stats").innerHTML = [
        ["Registrants", s.registrants], ["Called", s.called], ["Attended", s.attended],
        ["Calls placed", s.placed], ["Answered", s.answered], ["Voicemails", s.voicemails],
        ["Failures", s.failures], ["Talk time", s.durationSeconds + "s"], ["Est. cost", money(s.estimatedCostUsd)]
      ].map(([k,v]) => "<div class='stat'><span class='muted'>" + k + "</span><b>" + v + "</b></div>").join("");
      const sel = $("sessionId");
      const current = sel.value;
      sel.innerHTML = "<option value=''>All sessions</option>" + (overview.config.sessions || []).map(x => "<option value='" + x.id + "'>" + (x.label || x.id) + "</option>").join("");
      sel.value = current;
      $("upcoming").innerHTML = table(["Lead", "Phone", "Session", "Show", "Pending"], (overview.upcoming || []).map(u => [u.name, u.phone, u.sessionLabel || u.sessionId, u.showStartIso, (u.pendingStages || []).join(", ")]));
      $("dnc").innerHTML = table(["Phone", "Reason", "Source", "When"], (overview.dnc || []).map(d => [d.phone_e164, d.reason || "", d.source || "", d.created_at || ""]));
      const calls = await api("/api/dashboard/calls?" + query);
      $("calls").innerHTML = table(["When", "Lead", "Flow", "Status", "Answered", "Duration", "Cost", "Summary"], (calls.calls || []).map(c => [
        c.created_at, (c.lead_name || "") + "<br><span class='muted'>" + (c.lead_phone || "") + "</span>",
        c.flow, c.status, c.answered_by || "", (c.duration_seconds || 0) + "s", money(c.estimated_total_cost_usd),
        (c.summary || "") + (c.transcript ? "<details><summary>Transcript</summary><pre>" + String(c.transcript).replace(/</g,"&lt;") + "</pre></details>" : "")
      ]));
      const leads = await api("/api/dashboard/leads?" + query);
      $("leads").innerHTML = (leads.leads || []).map(l => {
        const history = (l.calls || []).map(c => c.created_at + " · " + c.flow + " · " + c.status + " · " + (c.summary || "")).join("<br>") || "No calls yet";
        return "<div class='card'><b>" + (l.first_name || "") + " " + (l.last_name || "") + "</b> <span class='pill'>" + (l.joined_live ? "attended" : "not attended") + "</span><div class='muted'>" +
          (l.phone_e164 || "") + " · consent " + (l.voice_consent ? "yes" : "no") + " · " + (l.session_label || l.session_id) + "</div><div>" + history + "</div></div>";
      }).join("") || "<p class='muted'>No registrants yet.</p>";
    }
    $("loginBtn").onclick = async () => {
      $("loginError").classList.add("hidden");
      const password = $("password").value;
      const res = await fetch("/api/dashboard/login", { method: "POST", headers: { "Content-Type": "application/json" }, credentials: "include", body: JSON.stringify({ password }) });
      const data = await res.json();
      if (!data.ok) { $("loginError").textContent = data.error || "Login failed"; $("loginError").classList.remove("hidden"); return; }
      sessionStorage.setItem(tokenKey, password);
      $("loginCard").classList.add("hidden");
      $("app").classList.remove("hidden");
      await load();
    };
    $("refreshBtn").onclick = () => load().catch(err => alert(err.message));
    async function downloadCsv(path, filename) {
      const res = await fetch(path, { credentials: "include", headers: authHeaders() });
      if (!res.ok) throw new Error("Export failed");
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      a.click();
      URL.revokeObjectURL(url);
    }
    $("exportCalls").onclick = () => downloadCsv("/api/dashboard/export?type=calls&" + qs(), "calls.csv").catch(err => alert(err.message));
    $("exportLeads").onclick = () => downloadCsv("/api/dashboard/export?type=registrants&" + qs(), "registrants.csv").catch(err => alert(err.message));
    $("exportDnc").onclick = () => downloadCsv("/api/dashboard/export?type=dnc", "dnc.csv").catch(err => alert(err.message));
    $("addDnc").onclick = async () => {
      try {
        await api("/api/dashboard/dnc", { method: "POST", body: JSON.stringify({ phone: $("dncPhone").value, reason: $("dncReason").value }) });
        await load();
      } catch (err) { alert(err.message || "Could not add number"); }
    };
    $("importBtn").onclick = async () => {
      try {
        const kind = $("csvKind").value;
        const path = kind === "attendance" ? "/api/attendance/import" : "/api/registrants/import";
        const res = await fetch(path, { method: "POST", credentials: "include", headers: Object.assign({ "Content-Type": "text/csv" }, authHeaders()), body: $("csvText").value });
        $("importResult").textContent = await res.text();
        await load();
      } catch (err) { $("importResult").textContent = err.message || "Import failed"; }
    };
    if (sessionStorage.getItem(tokenKey)) {
      $("loginCard").classList.add("hidden");
      $("app").classList.remove("hidden");
      load().catch(() => { $("loginCard").classList.remove("hidden"); $("app").classList.add("hidden"); });
    }
  </script>
</body>
</html>`;
