const CITIES = ["Lahore", "Faisalabad", "Multan", "Islamabad", "Karachi", "Peshawar"];
const COLORS = {
  Lahore: "#c6ff3d", Faisalabad: "#22e0ff", Multan: "#ff4d6d",
  Islamabad: "#ffb02e", Karachi: "#a78bfa", Peshawar: "#7fa6b8"
};
let MAX_POINTS = 30; // Default range
let currentData = {}; // Store latest data for filtering/sorting
let currentFilter = "all";
let currentSort = "aqi";
let hiddenCities = new Set();

// Map AQI to Category classes and colors
function getCategory(aqi) {
  if (aqi <= 50) return { label: "Good", cls: "good", color: "#c6ff3d" };
  if (aqi <= 100) return { label: "Moderate", cls: "moderate", color: "#ffe14d" };
  if (aqi <= 150) return { label: "Unhealthy", cls: "unhealthy", color: "#ff9a3d" };
  return { label: "Very Unhealthy", cls: "very-unhealthy", color: "#ff4d6d" };
}

function shortCat(c) {
  if (!c) return "";
  return c === "Unhealthy for Sensitive Groups" ? "Sens. groups" : c;
}

// ---------- Build Cards UI ----------
const cardsEl = document.getElementById("cards");
const emptyState = document.getElementById("emptyState");

CITIES.forEach(city => {
  const el = document.createElement("div");
  el.className = "card";
  el.id = "card-" + city;
  el.innerHTML = `
    <div class="city"><span class="city-dot"></span>${city}</div>
    <div class="suspect-pill">Suspect sensor</div>
    <div class="row"><span class="aqi">--</span><span class="cat">No data</span></div>
    <div class="gauge"><div class="gauge-fill"></div></div>
    <div class="meta">
      <div class="trust">Sensor trust: --</div>
      <div class="smog">Trap index: --</div>
    </div>
  `;
  el.addEventListener("click", () => openDrawer(city));
  cardsEl.appendChild(el);
});

// Number count up animation
function animateValue(obj, start, end, duration) {
  let startTimestamp = null;
  const step = (timestamp) => {
    if (!startTimestamp) startTimestamp = timestamp;
    const progress = Math.min((timestamp - startTimestamp) / duration, 1);
    obj.innerHTML = Math.floor(progress * (end - start) + start);
    if (progress < 1) window.requestAnimationFrame(step);
  };
  window.requestAnimationFrame(step);
}

function updateUI() {
  let displayCities = Object.values(currentData);

  // Filter
  if (currentFilter === "above150") displayCities = displayCities.filter(d => d.us_aqi > 150);
  if (currentFilter === "suspect") displayCities = displayCities.filter(d => d.flag === "suspect");

  // Sort
  displayCities.sort((a, b) => {
    if (currentSort === "az") return a.city.localeCompare(b.city);
    if (currentSort === "trust") return (b.trust_score || 0) - (a.trust_score || 0);
    return (b.us_aqi || 0) - (a.us_aqi || 0); // highest AQI
  });

  // Hide all, show filtered
  CITIES.forEach(c => document.getElementById("card-" + c).classList.add("hidden"));
  displayCities.forEach(d => {
    const card = document.getElementById("card-" + d.city);
    card.classList.remove("hidden");
    cardsEl.appendChild(card); // Re-order DOM
  });

  emptyState.classList.toggle("hidden", displayCities.length > 0);
}

function updateCard(d) {
  currentData[d.city] = { ...currentData[d.city], ...d };
  const el = document.getElementById("card-" + d.city);
  if (!el) return;

  const catInfo = getCategory(d.us_aqi || 0);
  
  // Top bar & dot classes
  el.className = `card ${catInfo.cls}` + (d.flag === "suspect" ? " is-suspect" : "");
  
  // AQI Number with animation
  const aqiEl = el.querySelector(".aqi");
  const prevAqi = parseInt(aqiEl.textContent) || 0;
  if (d.us_aqi != null) {
    animateValue(aqiEl, prevAqi, d.us_aqi, 800);
    aqiEl.style.color = catInfo.color;
    el.querySelector(".cat").textContent = shortCat(d.aqi_category);
    
    // Gauge fill
    const gaugeFill = el.querySelector(".gauge-fill");
    gaugeFill.style.width = Math.min((d.us_aqi / 250) * 100, 100) + "%";
  }

  if (d.trust_score != null) {
    el.querySelector(".trust").textContent = "Sensor trust: " + Math.round(d.trust_score) + "%";
  }
  if (d.smog_trap_index != null) {
    el.querySelector(".smog").textContent = "Trap index: " + Number(d.smog_trap_index).toFixed(1);
  }

  updateUI(); // Re-apply filters/sorting
}

// ---------- Toolbar Events ----------
document.querySelectorAll(".filter-group .btn").forEach(btn => {
  btn.addEventListener("click", (e) => {
    document.querySelectorAll(".filter-group .btn").forEach(b => b.classList.remove("active"));
    e.target.classList.add("active");
    currentFilter = e.target.dataset.filter;
    updateUI();
  });
});

document.querySelectorAll(".sort-group .btn").forEach(btn => {
  btn.addEventListener("click", (e) => {
    document.querySelectorAll(".sort-group .btn").forEach(b => b.classList.remove("active"));
    e.target.classList.add("active");
    currentSort = e.target.dataset.sort;
    updateUI();
  });
});

// ---------- Chart Logic ----------
const series = {};            
CITIES.forEach(c => (series[c] = new Map()));
let chart = null;

const guidePlugin = {
  id: "guide150",
  beforeDatasetsDraw(ch) {
    const { ctx, chartArea, scales } = ch;
    if (!chartArea || !scales.y) return;
    const y = scales.y.getPixelForValue(150);
    if (y < chartArea.top || y > chartArea.bottom) return;
    
    ctx.save();
    ctx.fillStyle = "rgba(255, 77, 109, 0.05)"; 
    ctx.fillRect(chartArea.left, chartArea.top, chartArea.right - chartArea.left, y - chartArea.top);
    ctx.setLineDash([6, 4]);
    ctx.strokeStyle = "#ff4d6d";
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(chartArea.left, y);
    ctx.lineTo(chartArea.right, y);
    ctx.stroke();
    ctx.restore();
  }
};

// Custom Crosshair Plugin
const crosshairPlugin = {
  id: 'crosshair',
  afterDraw: chart => {
    if (chart.tooltip?._active?.length) {
      const x = chart.tooltip._active[0].element.x;
      const { top, bottom } = chart.chartArea;
      const ctx = chart.ctx;
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(x, top);
      ctx.lineTo(x, bottom);
      ctx.lineWidth = 1;
      ctx.strokeStyle = 'rgba(198, 255, 61, 0.4)';
      ctx.stroke();
      ctx.restore();
    }
  }
};

function fmt(ts) {
  const d = new Date(ts);
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function buildChart() {
  if (typeof Chart === "undefined") return;
  
  Chart.defaults.color = '#7fa6b8';
  Chart.defaults.font.family = "'Space Grotesk', sans-serif";

  chart = new Chart(document.getElementById("chart"), {
    type: "line",
    data: { labels: [], datasets: CITIES.map(c => ({
      label: c, data: [], borderColor: COLORS[c], backgroundColor: COLORS[c],
      borderWidth: 2, tension: 0.3, pointRadius: 0, pointHoverRadius: 4, spanGaps: true
    })) },
    options: {
      responsive: true, maintainAspectRatio: false, animation: false,
      interaction: { mode: 'index', intersect: false },
      scales: { 
        y: { beginAtZero: true, suggestedMax: 250, grid: { color: '#1a3a52' } },
        x: { grid: { display: false } }
      },
      plugins: { 
        legend: { display: false }, // Custom legend on cards
        tooltip: {
          backgroundColor: '#0e2233', titleColor: '#eafcff', bodyColor: '#7fa6b8',
          borderColor: '#1a3a52', borderWidth: 1, padding: 12
        }
      }
    },
    plugins: [guidePlugin, crosshairPlugin]
  });
}

function refreshChart() {
  if (!chart) return;
  const all = new Set();
  CITIES.forEach(c => { if(!hiddenCities.has(c)) series[c].forEach((_, ts) => all.add(ts)); });
  const labels = Array.from(all).sort((a, b) => a - b).slice(-MAX_POINTS);
  
  chart.data.labels = labels.map(fmt);
  chart.data.datasets.forEach((ds, i) => {
    const city = CITIES[i];
    ds.hidden = hiddenCities.has(city);
    const m = series[city];
    ds.data = labels.map(ts => (m.has(ts) ? m.get(ts) : null));
  });
  chart.update();
}

function addPoint(city, observedAt, aqi) {
  if (!series[city] || aqi == null) return;
  series[city].set(new Date(observedAt).getTime(), aqi);
}

// Range Buttons
document.querySelectorAll(".range-group .btn-small").forEach(btn => {
  btn.addEventListener("click", (e) => {
    document.querySelectorAll(".range-group .btn-small").forEach(b => b.classList.remove("active"));
    e.target.classList.add("active");
    MAX_POINTS = parseInt(e.target.dataset.range);
    refreshChart();
  });
});

// ---------- Drawer Logic ----------
const drawer = document.getElementById("drawer");
const backdrop = document.getElementById("drawerBackdrop");
const closeBtn = document.getElementById("closeDrawer");
const drawerContent = document.getElementById("drawerContent");

function closeDrawer() {
  drawer.classList.remove("open");
  backdrop.classList.remove("open");
}

closeBtn.addEventListener("click", closeDrawer);
backdrop.addEventListener("click", closeDrawer);
document.addEventListener("keydown", (e) => { if(e.key === "Escape") closeDrawer(); });

function openDrawer(city) {
  const d = currentData[city] || { us_aqi: 0, aqi_category: "No Data", trust_score: 0, smog_trap_index: 0 };
  const cat = getCategory(d.us_aqi);
  
  let advice = "Air quality is satisfactory, and air pollution poses little or no risk.";
  if (d.us_aqi > 50) advice = "Air quality is acceptable. However, there may be a risk for some people.";
  if (d.us_aqi > 100) advice = "Members of sensitive groups may experience health effects.";
  if (d.us_aqi > 150) advice = "Everyone may begin to experience health effects.";
  if (d.us_aqi > 200) advice = "Health alert: everyone may experience more serious health effects.";

  drawerContent.innerHTML = `
    <h2 style="margin-top:0; font-size:32px; font-weight:700; color:${cat.color}">${city}</h2>
    <div style="font-size:64px; font-weight:700; line-height:1; margin:16px 0">${d.us_aqi || '--'}</div>
    <div style="font-size:16px; color:${cat.color}; margin-bottom:24px">${d.aqi_category || 'Unknown'}</div>
    
    <h3 style="font-size:14px; color:var(--muted); text-transform:uppercase;">Health Advice</h3>
    <p style="font-size:15px; line-height:1.5; color:var(--text); margin-bottom:24px">${advice}</p>
    
    <div style="display:grid; grid-template-columns:1fr 1fr; gap:16px; margin-bottom:24px">
      <div style="background:rgba(255,255,255,0.05); padding:12px; border-radius:8px">
        <div style="font-size:12px; color:var(--muted)">Sensor Trust</div>
        <div style="font-size:24px; font-weight:700">${Math.round(d.trust_score || 0)}%</div>
      </div>
      <div style="background:rgba(255,255,255,0.05); padding:12px; border-radius:8px">
        <div style="font-size:12px; color:var(--muted)">Trap Index</div>
        <div style="font-size:24px; font-weight:700">${Number(d.smog_trap_index || 0).toFixed(1)}</div>
      </div>
    </div>

    <button class="btn" style="width:100%; padding:12px; border-color:var(--very-unhealthy); color:var(--very-unhealthy)" 
      onclick="document.getElementById('drawer').classList.remove('open'); document.getElementById('drawerBackdrop').classList.remove('open'); toggleCityVisibility('${city}')">
      Hide on chart
    </button>
  `;
  
  drawer.classList.add("open");
  backdrop.classList.add("open");
}

function toggleCityVisibility(city) {
  if (hiddenCities.has(city)) hiddenCities.delete(city);
  else hiddenCities.add(city);
  refreshChart();
}

// ---------- Alerts ----------
let alertTimer = null;
async function loadAlerts() {
  const ul = document.getElementById("alerts");
  try {
    const list = await (await fetch("/api/alerts")).json();
    ul.innerHTML = "";
    if (!list.length) { ul.innerHTML = '<li class="muted">No active alerts</li>'; return; }
    list.forEach(a => {
      const li = document.createElement("li");
      li.className = a.type; 
      li.textContent = a.message;
      ul.appendChild(li);
    });
  } catch (e) {
    ul.innerHTML = '<li class="muted">No data yet</li>';
  }
}
function scheduleAlerts() {
  clearTimeout(alertTimer);
  alertTimer = setTimeout(loadAlerts, 1000);
}

// ---------- WebSocket & Init ----------
const dot = document.getElementById("dot");
const liveText = document.getElementById("liveText");
let retry = 1000;

function setStatus(cls, text) {
  dot.className = "dot " + cls;
  liveText.textContent = text;
}

function connect() {
  setStatus("wait", "Connecting...");
  const proto = location.protocol === "https:" ? "wss://" : "ws://";
  // Agar aap direct API use kar rahe hain to 'ws://localhost:8000/ws' use karein
  const ws = new WebSocket(proto + location.host + "/ws"); 
  
  ws.onopen = () => { retry = 1000; setStatus("on", "Live mode"); };
  ws.onmessage = ev => {
    try {
      const d = JSON.parse(ev.data);
      updateCard(d);
      addPoint(d.city, d.observed_at, d.us_aqi);
      refreshChart();
      scheduleAlerts();
    } catch (e) { console.error("bad event", e); }
  };
  ws.onclose = () => {
    setStatus("wait", "Reconnecting...");
    setTimeout(connect, retry);
    retry = Math.min(retry * 2, 15000);
  };
  ws.onerror = () => ws.close();
}

async function init() {
  buildChart();
  try {
    const latest = await (await fetch("/api/latest")).json();
    latest.forEach(updateCard);
  } catch (e) { console.error("latest failed", e); }

  await Promise.all(CITIES.map(async city => {
    try {
      const rows = await (await fetch("/api/history?city=" + city + "&limit=100")).json();
      rows.forEach(r => addPoint(city, r.observed_at, r.us_aqi));
    } catch (e) { console.error("history failed", city, e); }
  }));
  refreshChart();
  loadAlerts();
  connect();
}

init();