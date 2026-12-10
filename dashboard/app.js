/* Smog Watch Punjab — Environmental Intelligence Dashboard */
(() => {
  "use strict";

  // Verified supported cities & coordinates (mirrors ingestor/src/ingestor.py & api/main.py)
  const CITIES = ["Lahore", "Faisalabad", "Multan", "Islamabad", "Karachi", "Peshawar"];
  const PUNJAB_CORE_CITIES = ["Lahore", "Faisalabad", "Multan"];
  const CITY_COORDS = {
    Lahore: [31.5497, 74.3436],
    Faisalabad: [31.4504, 73.1350],
    Multan: [30.1575, 71.5249],
    Islamabad: [33.6844, 73.0479],
    Karachi: [24.8607, 67.0011],
    Peshawar: [34.0151, 71.5785],
  };

  // Restrained neutral/muted series palette for monochromatic dark theme
  const CITY_COLORS = {
    Lahore: "#F2F2F2",
    Faisalabad: "#A0A0A0",
    Multan: "#D4A373",
    Islamabad: "#8E9AAF",
    Karachi: "#707070",
    Peshawar: "#B8A99A",
  };

  // Existing backend thresholds (from api/main.py & worker/src/main.py)
  const THRESHOLDS = {
    AQI_ALERT: 150,
    AQI_CRITICAL: 200,
    SMOG_ALERT: 60,
    GAP_SUSPECT: 40,
    STUCK_HOURS: 4,
  };

  const VIEW_META = {
    overview: {
      title: "Overview",
      subtitle: "Live regional air quality & sensor reliability telemetry",
    },
    map: {
      title: "Map",
      subtitle: "Monitored station coordinates, live AQI, and sensor status",
    },
    analytics: {
      title: "Analytics",
      subtitle: "Historical pollution trends, city comparison, and sensor trust",
    },
    alerts: {
      title: "Alerts",
      subtitle: "Active pollution thresholds and sensor integrity alerts",
    },
  };

  const VALID_VIEWS = Object.keys(VIEW_META);
  const prefersReducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  // ---------- Application State ----------
  const state = {
    activeView: "overview",
    mapFittedOnce: false,
    currentData: {},           // latest merged telemetry per city
    historySeries: {},         // city -> Map(tsMs -> { us_aqi, pm25 })
    trustSeries: {},           // city -> Map(tsMs -> { trust_score, gap_pct, api_pm25, sensor_pm25, flag })
    backendAlerts: [],         // raw /api/alerts payload
    stats: null,               // raw /api/stats payload
    currentFilter: "all",
    currentSort: "aqi",
    selectedMapCity: null,
    analyticsMetric: "aqi",    // 'aqi' | 'pm25' | 'trust'
    windowMode: "points",      // 'points' | 'time'
    maxPoints: 30,             // 15 | 30 | 45
    timeRange: "24h",          // '24h' | '7d' | '30d'
    hiddenCities: new Set(),
    alertSeverityFilter: "active",
    alertCityFilter: "all",
    lastUpdatedTs: null,
    apiHealthy: true,
    hasLoadedInitial: false,
    desktopSidebarCollapsed: false,
    ws: null,
    wsRetryMs: 1000,
    wsReconnectTimer: null,
    alertTimer: null,
  };

  CITIES.forEach((c) => {
    state.historySeries[c] = new Map();
    state.trustSeries[c] = new Map();
  });

  // ---------- Utilities ----------
  function escapeHtml(str) {
    if (str == null) return "";
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function getCategory(aqi) {
    if (aqi == null || Number.isNaN(Number(aqi))) {
      return { label: "No data", short: "No data", cls: "unknown", color: "#707070" };
    }
    const v = Number(aqi);
    if (v <= 50) return { label: "Good", short: "Good", cls: "good", color: "#22C55E" };
    if (v <= 100) return { label: "Moderate", short: "Moderate", cls: "moderate", color: "#EAB308" };
    if (v <= 150) return { label: "Unhealthy for Sensitive Groups", short: "Sens. groups", cls: "sensitive", color: "#F59E0B" };
    if (v <= 200) return { label: "Unhealthy", short: "Unhealthy", cls: "unhealthy", color: "#F97316" };
    if (v <= 300) return { label: "Very Unhealthy", short: "Very unhealthy", cls: "very-unhealthy", color: "#EF4444" };
    return { label: "Hazardous", short: "Hazardous", cls: "very-unhealthy", color: "#EF4444" };
  }

  function shortCat(c) {
    if (!c) return "No data";
    return c === "Unhealthy for Sensitive Groups" ? "Sens. groups" : c;
  }

  function formatTimestamp(iso) {
    if (!iso) return "Unavailable";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "Unavailable";
    return d.toLocaleString([], {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  }

  function formatChartTime(tsMs, spanHours) {
    const d = new Date(tsMs);
    if (spanHours > 36) {
      return d.toLocaleString([], { month: "short", day: "numeric", hour: "2-digit" });
    }
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }

  function setLastUpdated(isoOrNow) {
    const d = isoOrNow ? new Date(isoOrNow) : new Date();
    if (Number.isNaN(d.getTime())) return;
    if (!state.lastUpdatedTs || d.getTime() >= state.lastUpdatedTs) {
      state.lastUpdatedTs = d.getTime();
      const el = document.getElementById("lastUpdated");
      if (el) {
        const isToday = d.toDateString() === new Date().toDateString();
        el.textContent = isToday
          ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })
          : formatTimestamp(d.toISOString());
        el.setAttribute("datetime", d.toISOString());
      }
    }
  }

  /**
   * Animate a numeric readout smoothly between real values while respecting reduced motion.
   */
  function animateMetric(el, target, { duration = 440, decimals = 0, suffix = "", startVal = null } = {}) {
    if (!el || !Number.isFinite(target)) return;
    if (el._animFrame) {
      window.cancelAnimationFrame(el._animFrame);
      el._animFrame = null;
    }
    const start = Number.isFinite(startVal)
      ? startVal
      : Number.isFinite(el._numVal)
        ? el._numVal
        : target;
    el._numVal = target;

    const formatVal = (v) => (decimals > 0 ? v.toFixed(decimals) : String(Math.round(v))) + suffix;
    if (prefersReducedMotion || start === target) {
      el.textContent = formatVal(target);
      return;
    }

    let startTs = null;
    const step = (ts) => {
      if (!startTs) startTs = ts;
      const t = Math.min((ts - startTs) / duration, 1);
      const eased = 1 - Math.pow(1 - t, 3);
      el.textContent = formatVal(start + (target - start) * eased);
      if (t < 1) {
        el._animFrame = window.requestAnimationFrame(step);
      } else {
        el.textContent = formatVal(target);
        el._animFrame = null;
      }
    };
    el._animFrame = window.requestAnimationFrame(step);
  }

  function animateValue(el, start, end, duration) {
    animateMetric(el, end, { duration, startVal: start });
  }

  /**
   * Apply one-shot staggered entrance animation to a list of elements without re-running on live ticks.
   */
  function triggerStagger(elements) {
    if (prefersReducedMotion || !elements || !elements.length) return;
    elements.forEach((el, idx) => {
      if (!el || el.classList.contains("hidden")) return;
      el.classList.remove("is-entering");
      el.style.setProperty("--stagger", String(Math.min(idx, 7)));
      void el.offsetWidth;
      el.classList.add("is-entering");
      clearTimeout(el._enterTimer);
      el._enterTimer = setTimeout(() => el.classList.remove("is-entering"), 480 + idx * 45);
    });
  }

  function setLoadingSkeletons(isLoading) {
    document.querySelectorAll(".kpi-card, .cards .card").forEach((el) => {
      el.classList.toggle("is-loading", isLoading);
    });
  }

  function resizeActiveVisuals() {
    syncResponsiveChartOptions();
    overviewTrendChart?.resize();
    primaryChart?.resize();
    compareChart?.resize();
    trustChart?.resize();
    if (state.activeView === "map" && leafletMap) {
      leafletMap.invalidateSize({ animate: false });
    }
  }

  // ---------- View Routing & Responsive Sidebar ----------
  function parseViewFromHash() {
    const raw = (window.location.hash || "")
      .replace(/^#\/?/, "")
      .replace(/\/+$/, "")
      .toLowerCase();
    return VALID_VIEWS.includes(raw) ? raw : "overview";
  }

  /**
   * Enforce a single active navigation item by clearing every tab before activating target.
   */
  function setActiveNavItem(viewName) {
    const target = VALID_VIEWS.includes(viewName) ? viewName : "overview";
    const navLinks = Array.from(document.querySelectorAll(".sidebar-nav .nav-link"));
    navLinks.forEach((link) => {
      link.classList.remove("active");
      link.removeAttribute("aria-current");
    });

    const activeLink = navLinks.find((link) => link.dataset.view === target) || null;
    if (activeLink) {
      activeLink.classList.add("active");
      activeLink.setAttribute("aria-current", "page");
    }
    return activeLink;
  }

  function syncActiveViewPanel(viewName) {
    const target = VALID_VIEWS.includes(viewName) ? viewName : "overview";
    document.querySelectorAll(".view-panel").forEach((panel) => {
      const isActive = panel.dataset.view === target;
      panel.classList.toggle("active", isActive);
      panel.classList.toggle("hidden", !isActive);
      panel.setAttribute("aria-hidden", String(!isActive));
    });
  }

  function isMobileViewport() {
    return window.innerWidth < 1024;
  }

  function syncSidebarA11y() {
    const shell = document.querySelector(".app-shell");
    const sidebar = document.getElementById("sidebar");
    const toggleBtn = document.getElementById("sidebarToggleBtn");
    if (!sidebar) return;

    if (isMobileViewport()) {
      shell?.classList.remove("sidebar-collapsed");
      const isOpen = sidebar.classList.contains("open");
      sidebar.setAttribute("aria-hidden", String(!isOpen));
      toggleBtn?.setAttribute("aria-expanded", String(isOpen));
      toggleBtn?.setAttribute("aria-label", isOpen ? "Close navigation menu" : "Open navigation menu");
    } else {
      sidebar.classList.remove("open");
      document.getElementById("sidebarBackdrop")?.classList.remove("open");
      shell?.classList.toggle("sidebar-collapsed", state.desktopSidebarCollapsed);
      const isExpanded = !state.desktopSidebarCollapsed;
      sidebar.setAttribute("aria-hidden", String(!isExpanded));
      toggleBtn?.setAttribute("aria-expanded", String(isExpanded));
      toggleBtn?.setAttribute("aria-label", isExpanded ? "Collapse navigation sidebar" : "Expand navigation sidebar");
    }
  }

  function setSidebarOpen(open, { returnFocus = false } = {}) {
    const sidebar = document.getElementById("sidebar");
    const backdrop = document.getElementById("sidebarBackdrop");
    const toggleBtn = document.getElementById("sidebarToggleBtn");
    if (!sidebar) return;

    if (!isMobileViewport()) {
      state.desktopSidebarCollapsed = !open;
      syncSidebarA11y();
      setTimeout(resizeActiveVisuals, 260);
      return;
    }

    const wasOpen = sidebar.classList.contains("open");
    sidebar.classList.toggle("open", open);
    backdrop?.classList.toggle("open", open);
    syncSidebarA11y();

    if (open && !wasOpen) {
      const activeLink = sidebar.querySelector(".nav-link.active") || sidebar.querySelector(".nav-link");
      window.requestAnimationFrame(() => activeLink?.focus());
    } else if (!open && wasOpen && returnFocus) {
      toggleBtn?.focus();
    }
  }

  function toggleSidebar() {
    if (isMobileViewport()) {
      const isOpen = document.getElementById("sidebar")?.classList.contains("open");
      setSidebarOpen(!isOpen, { returnFocus: isOpen });
    } else {
      state.desktopSidebarCollapsed = !state.desktopSidebarCollapsed;
      syncSidebarA11y();
      setTimeout(resizeActiveVisuals, 260);
    }
  }

  function navigateTo(viewName, { pushHistory = true } = {}) {
    const target = VALID_VIEWS.includes(viewName) ? viewName : "overview";
    const viewChanged = state.activeView !== target;
    state.activeView = target;

    // Sync hash cleanly without triggering browser anchor scrolling
    const expectedHash = `#/${target}`;
    if (window.location.hash !== expectedHash) {
      if (pushHistory && window.history?.pushState) {
        window.history.pushState({ view: target }, "", expectedHash);
      } else {
        window.history.replaceState({ view: target }, "", expectedHash);
      }
    }

    // Enforce single active sidebar item (clears all others first)
    setActiveNavItem(target);

    // Clear stale focus from any previously focused inactive nav tab (e.g., on back/forward or quick links)
    const focusedEl = document.activeElement;
    if (focusedEl && focusedEl.classList?.contains("nav-link") && focusedEl.dataset.view !== target) {
      focusedEl.blur();
    }

    // Update topbar header title & subtitle
    const meta = VIEW_META[target];
    const titleEl = document.getElementById("viewTitle");
    const subEl = document.getElementById("viewSubtitle");
    if (titleEl) titleEl.textContent = meta.title;
    if (subEl) subEl.textContent = meta.subtitle;

    // Show ONLY the active view; hide all others
    syncActiveViewPanel(target);

    // Close mobile sidebar after selecting a navigation item without collapsing desktop rail
    if (isMobileViewport()) {
      setSidebarOpen(false);
    }
    if (viewChanged) {
      window.scrollTo(0, 0);
    }

    // Trigger post-activation resize/render & subtle staggered entrance
    window.requestAnimationFrame(() => {
      if (target === "map" && leafletMap) {
        leafletMap.invalidateSize({ animate: false });
        if (!state.mapFittedOnce) {
          
          focusPunjabMap();
          state.mapFittedOnce = true;
        }
        setTimeout(() => {
          if (state.activeView === "map" && leafletMap) {
            leafletMap.invalidateSize({ animate: false });
          }
        }, 220);
      } else if (target === "analytics") {
        syncResponsiveChartOptions();
        primaryChart?.resize();
        compareChart?.resize();
        trustChart?.resize();
        refreshAllCharts();
        triggerStagger(document.querySelectorAll("#view-analytics .chart-panel"));
      } else if (target === "overview") {
        syncResponsiveChartOptions();
        overviewTrendChart?.resize();
        refreshOverviewTrendChart();
        triggerStagger(document.querySelectorAll("#view-overview .kpi-card"));
        triggerStagger(document.querySelectorAll("#cards .card"));
      } else if (target === "alerts") {
        renderAlerts();
        triggerStagger(document.querySelectorAll("#alerts .alert-item"));
      }
    });
  }

  // ---------- Overview Cards, KPIs & Summaries ----------
  const cardsEl = document.getElementById("cards");
  const emptyStateEl = document.getElementById("emptyState");

  function buildCardsSkeleton() {
    if (!cardsEl) return;
    cardsEl.innerHTML = "";
    CITIES.forEach((city) => {
      const el = document.createElement("button");
      el.type = "button";
      el.className = "card";
      el.id = "card-" + city;
      el.setAttribute("aria-label", `${city} air quality details`);
      el.innerHTML = `
        <div class="city"><span class="city-dot"></span>${escapeHtml(city)}</div>
        <div class="suspect-pill">Suspect</div>
        <div class="row"><span class="aqi">--</span><span class="cat">Loading...</span></div>
        <div class="gauge"><div class="gauge-fill"></div></div>
        <div class="meta">
          <div class="meta-pm">PM2.5: --</div>
          <div class="trust">Trust: --</div>
          <div class="smog">Trap idx: --</div>
        </div>
      `;
      el.addEventListener("click", () => {
        openDrawer(city);
        selectMapCity(city, false);
      });
      cardsEl.appendChild(el);
    });
  }

  function updateKPIs() {
    const rows = Object.values(state.currentData);
    const withAqi = rows.filter((r) => r.us_aqi != null);
    const withPm = rows.filter((r) => r.pm25 != null);
    const withTrust = rows.filter((r) => r.trust_score != null);
    const suspectCount = rows.filter((r) => r.flag === "suspect").length;

    const maxAqiEl = document.getElementById("kpiMaxAqi");
    const maxCityEl = document.getElementById("kpiMaxCity");
    if (withAqi.length) {
      const worst = withAqi.reduce((a, b) => (b.us_aqi > a.us_aqi ? b : a));
      const cat = getCategory(worst.us_aqi);
      animateMetric(maxAqiEl, Number(worst.us_aqi));
      maxAqiEl.style.color = cat.color;
      maxCityEl.textContent = `${worst.city} — ${cat.label}`;
    } else {
      maxAqiEl._numVal = null;
      maxAqiEl.textContent = "--";
      maxAqiEl.style.color = "";
      maxCityEl.textContent = "No station AQI yet";
    }

    const avgPmEl = document.getElementById("kpiAvgPm25");
    const avgPmSubEl = document.getElementById("kpiAvgPm25Sub");
    if (withPm.length) {
      const avgPm = withPm.reduce((s, r) => s + Number(r.pm25), 0) / withPm.length;
      animateMetric(avgPmEl, avgPm, { decimals: 1, suffix: " µg/m³" });
      avgPmSubEl.textContent = `Across ${withPm.length} reporting station${withPm.length > 1 ? "s" : ""}`;
    } else {
      avgPmEl._numVal = null;
      avgPmEl.textContent = "--";
      avgPmSubEl.textContent = "Awaiting Open-Meteo readings";
    }

    const avgTrustEl = document.getElementById("kpiAvgTrust");
    const suspectEl = document.getElementById("kpiSuspectCount");
    if (withTrust.length) {
      const avgTrust = withTrust.reduce((s, r) => s + Number(r.trust_score), 0) / withTrust.length;
      animateMetric(avgTrustEl, Math.round(avgTrust), { suffix: "%" });
      avgTrustEl.style.color = avgTrust >= 70 ? "#22C55E" : avgTrust >= 40 ? "#F59E0B" : "#EF4444";
      suspectEl.textContent = suspectCount > 0
        ? `${suspectCount} station${suspectCount > 1 ? "s" : ""} flagged suspect`
        : "All reporting sensors healthy";
    } else {
      avgTrustEl._numVal = null;
      avgTrustEl.textContent = "--";
      avgTrustEl.style.color = "";
      suspectEl.textContent = "No sensor CSV trust scores yet";
    }

    const alertCntEl = document.getElementById("kpiAlertCount");
    const pipeEl = document.getElementById("kpiPipelineSub");
    const activeAlerts = buildAlertRecords().filter((a) => a.severity !== "resolved");
    animateMetric(alertCntEl, activeAlerts.length);
    alertCntEl.style.color = activeAlerts.some((a) => a.severity === "critical")
      ? "#EF4444"
      : activeAlerts.length > 0
        ? "#F59E0B"
        : "#22C55E";

    if (state.stats && state.stats.batches_by_status) {
      const b = state.stats.batches_by_status;
      const done = b.done || 0;
      const dead = b.dead || 0;
      const failed = b.failed || 0;
      pipeEl.textContent = dead || failed
        ? `Batches: ${done} done, ${failed} failed, ${dead} dead`
        : `Pipeline: ${done} batches processed`;
    } else {
      pipeEl.textContent = "Threshold rules active";
    }
  }

  function renderOverviewSpatialPreview() {
    const container = document.getElementById("overviewSpatialMap");
    if (!container) return;

    // Project real station lat/lon onto SVG coordinate space (Pakistan & Punjab network)
    const minLon = 65.8;
    const maxLon = 75.8;
    const minLat = 24.0;
    const maxLat = 35.0;
    const width = 560;
    const height = 215;
    const padX = 48;
    const padY = 24;

    const project = ([lat, lon]) => {
      const x = padX + ((lon - minLon) / (maxLon - minLon)) * (width - padX * 2);
      const y = height - padY - ((lat - minLat) / (maxLat - minLat)) * (height - padY * 2);
      return [x, y];
    };

    // Subtle Punjab corridor frame around Lahore, Faisalabad, Multan
    const punjabPts = [
      project([32.7, 70.8]),
      project([32.7, 75.0]),
      project([29.3, 74.2]),
      project([29.3, 70.5]),
    ].map((p) => p.join(",")).join(" ");

    // Coordinate grid lines
    const latLines = [26, 30, 34].map((lat) => {
      const [, y] = project([lat, minLon]);
      return `
        <line x1="${padX - 10}" y1="${y.toFixed(1)}" x2="${width - padX + 10}" y2="${y.toFixed(1)}" stroke="#252525" stroke-width="1" stroke-dasharray="3 4"/>
        <text x="10" y="${(y + 3).toFixed(1)}" fill="#707070" font-size="9.5" font-family="Inter, sans-serif">${lat}°N</text>
      `;
    }).join("");

    const lonLines = [68, 71, 74].map((lon) => {
      const [x] = project([minLat, lon]);
      return `
        <line x1="${x.toFixed(1)}" y1="12" x2="${x.toFixed(1)}" y2="${height - 18}" stroke="#252525" stroke-width="1" stroke-dasharray="3 4"/>
        <text x="${x.toFixed(1)}" y="${height - 5}" text-anchor="middle" fill="#707070" font-size="9.5" font-family="Inter, sans-serif">${lon}°E</text>
      `;
    }).join("");

    // Label offsets to prevent overlap between Islamabad, Peshawar, Faisalabad, Lahore
    const labelOffsets = {
      Lahore: { dx: 16, dy: 4, anchor: "start" },
      Faisalabad: { dx: -16, dy: 14, anchor: "end" },
      Multan: { dx: -16, dy: 4, anchor: "end" },
      Islamabad: { dx: 16, dy: -6, anchor: "start" },
      Peshawar: { dx: -16, dy: -6, anchor: "end" },
      Karachi: { dx: 16, dy: 4, anchor: "start" },
    };

    const nodes = CITIES.map((city) => {
      const coords = CITY_COORDS[city];
      if (!coords) return "";
      const [x, y] = project(coords);
      const d = state.currentData[city];
      const cat = getCategory(d?.us_aqi);
      const aqiTxt = d?.us_aqi != null ? Math.round(d.us_aqi) : "--";
      const isSuspect = d?.flag === "suspect";
      const off = labelOffsets[city] || { dx: 16, dy: 4, anchor: "start" };

      return `
        <g class="spatial-node" data-preview-city="${escapeHtml(city)}" role="button" tabindex="0" aria-label="Inspect ${escapeHtml(city)} on map">
          ${isSuspect ? `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="15" fill="none" stroke="#F59E0B" stroke-width="1.5" stroke-dasharray="3 2.5"/>` : ""}
          <circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="17" fill="${cat.color}" opacity="0.10"/>
          <circle class="node-core" cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="11" fill="${cat.color}" stroke="#050505" stroke-width="2"/>
          <text x="${x.toFixed(1)}" y="${(y + 3.5).toFixed(1)}" text-anchor="middle" fill="#050505" font-size="9.5" font-weight="700" font-family="Space Grotesk, sans-serif">${escapeHtml(aqiTxt)}</text>
          <text x="${(x + off.dx).toFixed(1)}" y="${(y + off.dy).toFixed(1)}" text-anchor="${off.anchor}" fill="#F2F2F2" font-size="11" font-weight="600" font-family="Inter, sans-serif">${escapeHtml(city)}</text>
        </g>
      `;
    }).join("");

    container.innerHTML = `
      <svg class="spatial-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="Geographic preview of air quality stations">
        ${latLines}
        ${lonLines}
        <polygon points="${punjabPts}" fill="rgba(255, 255, 255, 0.02)" stroke="#303030" stroke-width="1" stroke-dasharray="4 3"/>
        <text x="${project([32.4, 71.0])[0].toFixed(1)}" y="${project([32.4, 71.0])[1].toFixed(1)}" fill="#707070" font-size="9" font-weight="600" letter-spacing="0.06em" font-family="Inter, sans-serif">PUNJAB CORE</text>
        ${nodes}
      </svg>
    `;

    container.querySelectorAll("[data-preview-city]").forEach((el) => {
      const go = () => {
        const city = el.getAttribute("data-preview-city");
        navigateTo("map");
        window.requestAnimationFrame(() => selectMapCity(city, true));
      };
      el.addEventListener("click", go);
      el.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          go();
        }
      });
    });
  }

  function renderOverviewSensorHealth() {
    const container = document.getElementById("overviewSensorHealth");
    const badge = document.getElementById("overviewHealthBadge");
    if (!container) return;

    const rows = CITIES.map((city) => state.currentData[city] || { city });
    const okCount = rows.filter((r) => r.flag === "ok").length;
    const suspectCount = rows.filter((r) => r.flag === "suspect").length;

    if (badge) {
      if (suspectCount > 0) {
        badge.textContent = `${suspectCount} Suspect`;
        badge.style.color = "#F59E0B";
        badge.style.background = "rgba(245, 158, 11, 0.10)";
        badge.style.borderColor = "rgba(245, 158, 11, 0.3)";
      } else if (okCount > 0) {
        badge.textContent = `${okCount}/6 Healthy`;
        badge.style.color = "#22C55E";
        badge.style.background = "rgba(34, 197, 94, 0.10)";
        badge.style.borderColor = "rgba(34, 197, 94, 0.28)";
      } else {
        badge.textContent = "Awaiting CSV";
        badge.style.color = "";
        badge.style.background = "";
        badge.style.borderColor = "";
      }
    }

    container.innerHTML = "";
    rows.forEach((d) => {
      const trust = d.trust_score != null ? Math.max(0, Math.min(100, Math.round(d.trust_score))) : null;
      const barColor = trust == null ? "#303030" : trust >= 70 ? "#22C55E" : trust >= 40 ? "#F59E0B" : "#EF4444";
      const flagCls = d.flag === "suspect" ? "suspect" : d.flag === "ok" ? "ok" : "unknown";
      const flagLabel = d.flag === "suspect" ? "Suspect" : d.flag === "ok" ? "Healthy" : "No CSV";

      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "health-row";
      btn.innerHTML = `
        <span class="health-city">${escapeHtml(d.city)}</span>
        <span class="health-bar-track"><span class="health-bar-fill" style="width:${trust ?? 0}%; background:${barColor};"></span></span>
        <span class="health-pct">${trust != null ? trust + "%" : "--"}</span>
        <span class="health-flag ${flagCls}">${escapeHtml(flagLabel)}</span>
      `;
      btn.addEventListener("click", () => openDrawer(d.city));
      container.appendChild(btn);
    });
  }

  function renderOverviewAlertsSummary() {
    const listEl = document.getElementById("overviewAlertsSummary");
    if (!listEl) return;

    const active = buildAlertRecords().filter((a) => a.severity !== "resolved").slice(0, 4);
    listEl.innerHTML = "";

    if (!active.length) {
      const li = document.createElement("li");
      li.className = "compact-alert-empty";
      li.textContent = "All monitored stations are within pollution & sensor thresholds.";
      listEl.appendChild(li);
      return;
    }

    const sevLabels = { critical: "Critical", warning: "Warning", info: "Info" };
    active.forEach((a) => {
      const li = document.createElement("li");
      li.className = `compact-alert-item sev-${a.severity}`;
      li.innerHTML = `
        <div class="compact-alert-main">
          <div class="compact-alert-title">
            <span>${escapeHtml(a.title)}</span>
            <span class="alert-city-badge">${escapeHtml(a.city)}</span>
          </div>
          <div class="compact-alert-sub">${escapeHtml(a.explanation)}</div>
        </div>
        <span class="alert-sev-badge ${a.severity}">${escapeHtml(sevLabels[a.severity] || a.severity)}</span>
      `;
      listEl.appendChild(li);
    });
  }

  function updateCardsOrderAndFilter() {
    if (!cardsEl || !emptyStateEl) return;
    let displayCities = CITIES.map((c) => state.currentData[c] || { city: c });

    if (state.currentFilter === "above150") {
      displayCities = displayCities.filter((d) => (d.us_aqi || 0) > THRESHOLDS.AQI_ALERT);
    } else if (state.currentFilter === "suspect") {
      displayCities = displayCities.filter((d) => d.flag === "suspect");
    }

    displayCities.sort((a, b) => {
      if (state.currentSort === "az") return a.city.localeCompare(b.city);
      if (state.currentSort === "trust") return (b.trust_score ?? -1) - (a.trust_score ?? -1);
      return (b.us_aqi ?? -1) - (a.us_aqi ?? -1);
    });

    CITIES.forEach((c) => {
      const card = document.getElementById("card-" + c);
      if (card) card.classList.add("hidden");
    });

    displayCities.forEach((d) => {
      const card = document.getElementById("card-" + d.city);
      if (card) {
        card.classList.remove("hidden");
        cardsEl.appendChild(card);
      }
    });

    emptyStateEl.classList.toggle("hidden", displayCities.length > 0);
  }

  function mergeTelemetry(incoming, isWebSocket = false) {
    if (!incoming || !incoming.city) return;
    const prev = state.currentData[incoming.city] || { city: incoming.city };
    const prevObsMs = prev.observed_at ? new Date(prev.observed_at).getTime() : 0;
    const incObsMs = incoming.observed_at ? new Date(incoming.observed_at).getTime() : 0;
    const isStaleObs = prevObsMs > 0 && incObsMs > 0 && incObsMs < prevObsMs;

    const merged = { ...prev, ...incoming };
    if (isStaleObs) {
      merged.observed_at = prev.observed_at;
      merged.us_aqi = prev.us_aqi;
      merged.aqi_category = prev.aqi_category;
      merged.pm25 = prev.pm25;
      merged.smog_trap_index = prev.smog_trap_index;
    }

    if (isWebSocket && incoming.pm25 != null && incoming.source !== "open_meteo") {
      merged.sensor_pm25 = incoming.pm25;
      merged.pm25 = prev.pm25 != null ? prev.pm25 : incoming.pm25;
      if (incoming.observed_at) merged.trust_at = incoming.observed_at;
    }

    state.currentData[incoming.city] = merged;

    const updateTs = incoming.updated_at || incoming.observed_at;
    if (updateTs) {
      setLastUpdated(updateTs);
    }

    const el = document.getElementById("card-" + incoming.city);
    if (el) {
      const catInfo = getCategory(merged.us_aqi);
      const keepEnter = el.classList.contains("is-entering") ? " is-entering" : "";
      const keepHidden = el.classList.contains("hidden") ? " hidden" : "";
      el.className = `card ${catInfo.cls}` + (merged.flag === "suspect" ? " is-suspect" : "") + keepEnter + keepHidden;

      const aqiEl = el.querySelector(".aqi");
      const prevAqi = parseInt(aqiEl.textContent, 10);
      if (merged.us_aqi != null) {
        animateValue(aqiEl, Number.isFinite(prevAqi) ? prevAqi : 0, merged.us_aqi, 500);
        aqiEl.style.color = catInfo.color;
        el.querySelector(".cat").textContent = shortCat(merged.aqi_category || catInfo.label);
        el.querySelector(".gauge-fill").style.width = Math.min((merged.us_aqi / 250) * 100, 100) + "%";
      } else {
        aqiEl.textContent = "--";
        aqiEl.style.color = "";
        el.querySelector(".cat").textContent = "No data";
        el.querySelector(".gauge-fill").style.width = "0%";
      }

      const pmEl = el.querySelector(".meta-pm");
      pmEl.textContent = merged.pm25 != null
        ? `PM2.5: ${Number(merged.pm25).toFixed(1)} µg/m³`
        : "PM2.5: Unavailable";

      el.querySelector(".trust").textContent = merged.trust_score != null
        ? `Trust: ${Math.round(merged.trust_score)}%`
        : "Trust: --";

      el.querySelector(".smog").textContent = merged.smog_trap_index != null
        ? `Trap idx: ${Number(merged.smog_trap_index).toFixed(1)}`
        : "Trap idx: --";

      if (isWebSocket && !prefersReducedMotion) {
        el.classList.remove("ws-updated");
        void el.offsetWidth;
        el.classList.add("ws-updated");
        clearTimeout(el._wsPulseTimer);
        el._wsPulseTimer = setTimeout(() => el.classList.remove("ws-updated"), 700);
      }
    }

    updateCardsOrderAndFilter();
    renderOverviewSpatialPreview();
    renderOverviewSensorHealth();
    renderOverviewAlertsSummary();
    updateMapMarker(incoming.city);
    renderMapQuickPills();
    if (state.selectedMapCity === incoming.city) {
      renderMapInspector(incoming.city);
    }
    updateKPIs();
  }

  // ---------- Interactive Punjab Air Quality Map ----------
  let leafletMap = null;
  const mapMarkers = {};

  function initMap() {
    const mapContainer = document.getElementById("punjabMap");
    if (!mapContainer || typeof L === "undefined") {
      const overlay = document.getElementById("mapEmptyError");
      const txt = document.getElementById("mapEmptyErrorText");
      if (overlay && txt) {
        txt.textContent = "Map library could not be initialized. Station metrics remain available in Overview.";
        overlay.classList.remove("hidden");
      }
      return;
    }

    leafletMap = L.map(mapContainer, {
      center: [31.2, 72.8],
      zoom: 7,
      minZoom: 5,
      maxZoom: 12,
      zoomControl: true,
      attributionControl: true,
    });

    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    }).addTo(leafletMap);

    CITIES.forEach((city) => {
      const coords = CITY_COORDS[city];
      if (!coords) return;

      const marker = L.marker(coords, {
        icon: createMarkerIcon(city, null),
        keyboard: true,
        title: city,
      }).addTo(leafletMap);

      marker.bindTooltip(`${city}: Loading...`, {
        direction: "top",
        offset: [0, -14],
        className: "smog-tooltip",
      });

      marker.on("click", () => {
        selectMapCity(city, true);
      });

      mapMarkers[city] = marker;
    });

    if (state.activeView === "map") {
      focusPunjabMap();
      state.mapFittedOnce = true;
    }

    if (typeof ResizeObserver !== "undefined") {
      let mapResizeRaf = null;
      const ro = new ResizeObserver(() => {
        if (!leafletMap || state.activeView !== "map") return;
        if (mapResizeRaf) window.cancelAnimationFrame(mapResizeRaf);
        mapResizeRaf = window.requestAnimationFrame(() => {
          mapResizeRaf = null;
          if (leafletMap && mapContainer.offsetWidth > 0 && mapContainer.offsetHeight > 0) {
            leafletMap.invalidateSize({ animate: false });
            if (!state.mapFittedOnce) {
              focusPunjabMap();
              state.mapFittedOnce = true;
            }
          }
        });
      });
      ro.observe(mapContainer);
    }

    renderMapQuickPills();
  }

  function renderMapQuickPills() {
    const wrap = document.getElementById("mapStationQuickPills");
    if (!wrap) return;
    wrap.innerHTML = "";
    CITIES.forEach((city) => {
      const d = state.currentData[city];
      const cat = getCategory(d?.us_aqi);
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "city-pill" + (state.selectedMapCity === city ? " active" : "");
      btn.style.setProperty("--pill-color", cat.color);
      btn.innerHTML = `<span class="city-pill-swatch"></span>${escapeHtml(city)}`;
      btn.addEventListener("click", () => selectMapCity(city, true));
      wrap.appendChild(btn);
    });
  }

  function createMarkerIcon(city, data) {
    const aqi = data?.us_aqi;
    const cat = getCategory(aqi);
    const isSuspect = data?.flag === "suspect";
    const isSelected = state.selectedMapCity === city;
    const classes = [
      "station-marker",
      aqi == null ? "no-data" : "",
      isSuspect ? "is-suspect" : "",
      isSelected ? "is-selected" : "",
    ].filter(Boolean).join(" ");

    const bgStyle = aqi == null ? "" : `style="background:${cat.color};"`;
    const labelText = aqi != null ? Math.round(aqi) : "--";

    return L.divIcon({
      className: "station-marker-wrap",
      html: `<div class="${classes}" ${bgStyle}>${escapeHtml(labelText)}</div>`,
      iconSize: [32, 32],
      iconAnchor: [16, 16],
    });
  }

  function updateMapMarker(city) {
    const marker = mapMarkers[city];
    if (!marker) return;
    const d = state.currentData[city];
    marker.setIcon(createMarkerIcon(city, d));

    const cat = getCategory(d?.us_aqi);
    const pmTxt = d?.pm25 != null ? `${Number(d.pm25).toFixed(1)} µg/m³` : "N/A";
    const trustTxt = d?.trust_score != null ? `${Math.round(d.trust_score)}%` : "N/A";
    const aqiTxt = d?.us_aqi != null ? `${d.us_aqi} (${shortCat(d.aqi_category || cat.label)})` : "No reading";

    marker.setTooltipContent(
      `<strong>${escapeHtml(city)}</strong><br>` +
      `US AQI: ${escapeHtml(aqiTxt)}<br>` +
      `PM2.5: ${escapeHtml(pmTxt)} &bull; Trust: ${escapeHtml(trustTxt)}`
    );
  }

  function focusPunjabMap() {
    if (!leafletMap) return;
    const bounds = L.latLngBounds(PUNJAB_CORE_CITIES.concat(["Islamabad"]).map((c) => CITY_COORDS[c]));
    leafletMap.fitBounds(bounds, { padding: [46, 46], maxZoom: 8 });
    document.getElementById("mapFocusPunjabBtn")?.classList.add("active");
    document.getElementById("mapFitAllBtn")?.classList.remove("active");
  }

  function fitAllStationsMap() {
    if (!leafletMap) return;
    const bounds = L.latLngBounds(CITIES.map((c) => CITY_COORDS[c]));
    leafletMap.fitBounds(bounds, { padding: [36, 36], maxZoom: 7 });
    document.getElementById("mapFitAllBtn")?.classList.add("active");
    document.getElementById("mapFocusPunjabBtn")?.classList.remove("active");
  }

  function selectMapCity(city, panTo = false) {
    const prev = state.selectedMapCity;
    state.selectedMapCity = city;
    if (prev && prev !== city) updateMapMarker(prev);
    updateMapMarker(city);
    if (panTo && leafletMap && CITY_COORDS[city]) {
      leafletMap.panTo(CITY_COORDS[city], { animate: !prefersReducedMotion });
    }
    renderMapQuickPills();
    renderMapInspector(city);
  }

  function renderMapInspector(city) {
    const container = document.getElementById("mapInspectorContent");
    if (!container) return;

    const d = state.currentData[city];
    const coords = CITY_COORDS[city];
    const coordStr = coords ? `${coords[0].toFixed(4)}° N, ${coords[1].toFixed(4)}° E` : "Coordinates unavailable";

    if (!d || (d.us_aqi == null && d.pm25 == null && d.trust_score == null)) {
      container.innerHTML = `
        <div class="inspector-header">
          <div>
            <h3 class="inspector-city">${escapeHtml(city)}</h3>
            <div class="inspector-coords">${escapeHtml(coordStr)}</div>
          </div>
          <span class="status-pill unknown">No Data</span>
        </div>
        <p class="muted">No telemetry readings have been returned for ${escapeHtml(city)} yet.</p>
      `;
      return;
    }

    const cat = getCategory(d.us_aqi);
    const flagCls = d.flag === "suspect" ? "suspect" : d.flag === "ok" ? "ok" : "unknown";
    const flagLabel = d.flag === "suspect"
      ? "Suspect Sensor"
      : d.flag === "ok"
        ? "Sensor Healthy"
        : "No Sensor CSV";

    const pmVal = d.pm25 != null ? `${Number(d.pm25).toFixed(1)} µg/m³` : "Unavailable";
    const sensorPmVal = d.sensor_pm25 != null ? `${Number(d.sensor_pm25).toFixed(1)} µg/m³` : "Unavailable";
    const trustVal = d.trust_score != null ? `${Math.round(d.trust_score)}%` : "Unavailable";
    const gapVal = d.gap_pct != null ? `${Number(d.gap_pct).toFixed(1)}%` : "Unavailable";
    const smogVal = d.smog_trap_index != null ? Number(d.smog_trap_index).toFixed(1) : "Unavailable";
    const updatedStr = formatTimestamp(d.observed_at || d.trust_at);

    container.innerHTML = `
      <div class="inspector-header">
        <div>
          <h3 class="inspector-city">${escapeHtml(city)}</h3>
          <div class="inspector-coords">${escapeHtml(coordStr)}</div>
        </div>
        <span class="status-pill ${flagCls}">${escapeHtml(flagLabel)}</span>
      </div>

      <div class="inspector-metrics">
        <div class="metric-box">
          <div class="metric-box-label">US AQI</div>
          <div class="metric-box-val" style="color:${cat.color}">${d.us_aqi != null ? escapeHtml(d.us_aqi) : "--"}</div>
          <div class="kpi-sub">${escapeHtml(d.aqi_category || cat.label)}</div>
        </div>
        <div class="metric-box">
          <div class="metric-box-label">PM2.5 (Open-Meteo)</div>
          <div class="metric-box-val">${escapeHtml(pmVal)}</div>
          <div class="kpi-sub">Sensor: ${escapeHtml(sensorPmVal)}</div>
        </div>
        <div class="metric-box">
          <div class="metric-box-label">Sensor Trust Score</div>
          <div class="metric-box-val">${escapeHtml(trustVal)}</div>
          <div class="kpi-sub">Discrepancy: ${escapeHtml(gapVal)}</div>
        </div>
        <div class="metric-box">
          <div class="metric-box-label">Smog Trap Index</div>
          <div class="metric-box-val">${escapeHtml(smogVal)}</div>
          <div class="kpi-sub">Alert threshold: &ge; ${THRESHOLDS.SMOG_ALERT}</div>
        </div>
      </div>

      <div class="inspector-footer">
        <div class="inspector-updated">Last updated: <strong>${escapeHtml(updatedStr)}</strong></div>
        <div class="inspector-actions">
          <button type="button" class="btn-small active" id="inspectorOpenDrawerBtn">Full City Details</button>
          <button type="button" class="btn-small" id="inspectorCompareBtn">Isolate in Analytics</button>
        </div>
      </div>
    `;

    document.getElementById("inspectorOpenDrawerBtn")?.addEventListener("click", () => openDrawer(city));
    document.getElementById("inspectorCompareBtn")?.addEventListener("click", () => {
      state.hiddenCities.clear();
      CITIES.forEach((c) => {
        if (c !== city) state.hiddenCities.add(c);
      });
      renderCityPills();
      navigateTo("analytics");
    });
  }

  // ---------- Charts (Overview Trend + Analytics Suite) ----------
  let overviewTrendChart = null;
  let primaryChart = null;
  let compareChart = null;
  let trustChart = null;

  const guidePlugin = {
    id: "guide150",
    beforeDatasetsDraw(ch) {
      if (ch.canvas?.id === "chart" && state.analyticsMetric !== "aqi") return;
      const { ctx, chartArea, scales } = ch;
      if (!chartArea || !scales.y) return;
      const y = scales.y.getPixelForValue(THRESHOLDS.AQI_ALERT);
      if (y < chartArea.top || y > chartArea.bottom) return;

      ctx.save();
      ctx.fillStyle = "rgba(239, 68, 68, 0.05)";
      ctx.fillRect(chartArea.left, chartArea.top, chartArea.right - chartArea.left, y - chartArea.top);
      ctx.setLineDash([5, 4]);
      ctx.strokeStyle = "rgba(239, 68, 68, 0.65)";
      ctx.lineWidth = 1.1;
      ctx.beginPath();
      ctx.moveTo(chartArea.left, y);
      ctx.lineTo(chartArea.right, y);
      ctx.stroke();
      ctx.restore();
    },
  };

  const crosshairPlugin = {
    id: "crosshair",
    afterDraw(ch) {
      if (ch.tooltip?._active?.length) {
        const x = ch.tooltip._active[0].element.x;
        const { top, bottom } = ch.chartArea;
        const ctx = ch.ctx;
        ctx.save();
        ctx.beginPath();
        ctx.moveTo(x, top);
        ctx.lineTo(x, bottom);
        ctx.lineWidth = 1;
        ctx.strokeStyle = "rgba(242, 242, 242, 0.25)";
        ctx.stroke();
        ctx.restore();
      }
    },
  };

  function buildCharts() {
    if (typeof Chart === "undefined") return;

    Chart.defaults.color = "#A0A0A0";
    Chart.defaults.font.family = "'Inter', -apple-system, sans-serif";
    const animDuration = prefersReducedMotion ? 0 : 240;

    const tooltipDefaults = {
      backgroundColor: "#080808",
      titleColor: "#F2F2F2",
      bodyColor: "#A0A0A0",
      borderColor: "#303030",
      borderWidth: 1,
      padding: 10,
    };

    const gridColor = "#252525";

    const ovCanvas = document.getElementById("overviewTrendChart");
    if (ovCanvas) {
      overviewTrendChart = new Chart(ovCanvas, {
        type: "line",
        data: {
          labels: [],
          datasets: PUNJAB_CORE_CITIES.map((c) => ({
            label: c,
            data: [],
            borderColor: CITY_COLORS[c],
            backgroundColor: CITY_COLORS[c],
            borderWidth: 2,
            tension: 0.28,
            pointRadius: 1,
            pointHoverRadius: 4,
            spanGaps: true,
          })),
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          animation: { duration: animDuration },
          interaction: { mode: "index", intersect: false },
          scales: {
            y: { beginAtZero: true, suggestedMax: 200, grid: { color: gridColor } },
            x: { grid: { display: false }, ticks: { maxTicksLimit: 6 } },
          },
          plugins: {
            legend: {
              display: true,
              position: "bottom",
              labels: { boxWidth: 8, usePointStyle: true, padding: 10, color: "#A0A0A0" },
            },
            tooltip: tooltipDefaults,
          },
        },
        plugins: [guidePlugin],
      });
    }

    primaryChart = new Chart(document.getElementById("chart"), {
      type: "line",
      data: {
        labels: [],
        datasets: CITIES.map((c) => ({
          label: c,
          data: [],
          borderColor: CITY_COLORS[c],
          backgroundColor: CITY_COLORS[c],
          borderWidth: 2,
          tension: 0.28,
          pointRadius: 1.5,
          pointHoverRadius: 5,
          spanGaps: true,
        })),
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: { duration: animDuration },
        interaction: { mode: "index", intersect: false },
        scales: {
          y: { beginAtZero: true, suggestedMax: 220, grid: { color: gridColor } },
          x: { grid: { display: false }, ticks: { maxTicksLimit: 10 } },
        },
        plugins: {
          legend: {
            display: true,
            position: "bottom",
            labels: { boxWidth: 9, usePointStyle: true, padding: 14, color: "#A0A0A0" },
          },
          tooltip: tooltipDefaults,
        },
      },
      plugins: [guidePlugin, crosshairPlugin],
    });

    compareChart = new Chart(document.getElementById("compareChart"), {
      type: "bar",
      data: {
        labels: [],
        datasets: [
          { label: "US AQI", data: [], backgroundColor: "#E0E0E0", borderRadius: 3 },
          { label: "PM2.5 (µg/m³)", data: [], backgroundColor: "#666666", borderRadius: 3 },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: { duration: animDuration },
        scales: {
          y: { beginAtZero: true, grid: { color: gridColor } },
          x: { grid: { display: false } },
        },
        plugins: {
          legend: {
            position: "bottom",
            labels: { boxWidth: 9, usePointStyle: true, padding: 12, color: "#A0A0A0" },
          },
          tooltip: tooltipDefaults,
        },
      },
    });

    trustChart = new Chart(document.getElementById("trustChart"), {
      type: "line",
      data: {
        labels: [],
        datasets: CITIES.map((c) => ({
          label: c,
          data: [],
          borderColor: CITY_COLORS[c],
          backgroundColor: CITY_COLORS[c],
          borderWidth: 2,
          tension: 0.25,
          pointRadius: 1.5,
          pointHoverRadius: 4,
          spanGaps: true,
        })),
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: { duration: animDuration },
        interaction: { mode: "index", intersect: false },
        scales: {
          y: { min: 0, max: 100, grid: { color: gridColor } },
          x: { grid: { display: false }, ticks: { maxTicksLimit: 8 } },
        },
        plugins: {
          legend: {
            position: "bottom",
            labels: { boxWidth: 9, usePointStyle: true, padding: 12, color: "#A0A0A0" },
          },
          tooltip: tooltipDefaults,
        },
      },
    });

    syncResponsiveChartOptions();
  }

  /**
   * Tune Chart.js tick density, legend spacing, and font sizing across desktop and mobile viewports.
   */
  function syncResponsiveChartOptions() {
    if (typeof Chart === "undefined") return;
    const isMobile = window.innerWidth < 640;
    const isNarrow = window.innerWidth < 420;
    const tickFontSize = isNarrow ? 10 : isMobile ? 10.5 : 11.5;
    const legendFontSize = isNarrow ? 10.5 : isMobile ? 11 : 12;
    const legendPad = isMobile ? 8 : 12;
    const boxW = isMobile ? 7 : 9;

    Chart.defaults.font.size = tickFontSize;

    const applyLegend = (chart, padDesktop) => {
      if (!chart?.options?.plugins?.legend?.labels) return;
      chart.options.plugins.legend.labels.boxWidth = boxW;
      chart.options.plugins.legend.labels.padding = isMobile ? legendPad : padDesktop;
      chart.options.plugins.legend.labels.font = { size: legendFontSize };
    };

    if (overviewTrendChart) {
      overviewTrendChart.options.scales.x.ticks.maxTicksLimit = isMobile ? 4 : 6;
      overviewTrendChart.options.scales.x.ticks.font = { size: tickFontSize };
      overviewTrendChart.options.scales.y.ticks.font = { size: tickFontSize };
      applyLegend(overviewTrendChart, 10);
      overviewTrendChart.update("none");
    }

    if (primaryChart) {
      primaryChart.options.scales.x.ticks.maxTicksLimit = isNarrow ? 4 : isMobile ? 5 : 10;
      primaryChart.options.scales.x.ticks.font = { size: tickFontSize };
      primaryChart.options.scales.y.ticks.font = { size: tickFontSize };
      applyLegend(primaryChart, 14);
      primaryChart.update("none");
    }

    if (compareChart) {
      compareChart.options.scales.x.ticks.maxRotation = isMobile ? 35 : 0;
      compareChart.options.scales.x.ticks.minRotation = isNarrow ? 25 : 0;
      compareChart.options.scales.x.ticks.autoSkip = false;
      compareChart.options.scales.x.ticks.font = { size: tickFontSize };
      compareChart.options.scales.y.ticks.font = { size: tickFontSize };
      applyLegend(compareChart, 12);
      compareChart.update("none");
    }

    if (trustChart) {
      trustChart.options.scales.x.ticks.maxTicksLimit = isNarrow ? 4 : isMobile ? 5 : 8;
      trustChart.options.scales.x.ticks.font = { size: tickFontSize };
      trustChart.options.scales.y.ticks.font = { size: tickFontSize };
      applyLegend(trustChart, 12);
      trustChart.update("none");
    }
  }

  function addHistoryPoint(city, observedAt, usAqi, pm25) {
    if (!state.historySeries[city] || !observedAt) return;
    const ts = new Date(observedAt).getTime();
    if (Number.isNaN(ts)) return;
    const existing = state.historySeries[city].get(ts) || {};
    state.historySeries[city].set(ts, {
      us_aqi: usAqi != null ? usAqi : existing.us_aqi,
      pm25: pm25 != null ? pm25 : existing.pm25,
    });
  }

  function addTrustPoint(city, observedAt, row) {
    if (!state.trustSeries[city] || !observedAt) return;
    const ts = new Date(observedAt).getTime();
    if (Number.isNaN(ts)) return;
    state.trustSeries[city].set(ts, {
      trust_score: row.trust_score,
      gap_pct: row.gap_pct,
      api_pm25: row.api_pm25,
      sensor_pm25: row.sensor_pm25,
      flag: row.flag,
    });
  }

  function refreshOverviewTrendChart() {
    if (!overviewTrendChart) return;
    const tsSet = new Set();
    PUNJAB_CORE_CITIES.forEach((c) => {
      state.historySeries[c].forEach((_, ts) => tsSet.add(ts));
    });
    const labels = Array.from(tsSet).sort((a, b) => a - b).slice(-24);
    const spanHours = labels.length > 1 ? (labels[labels.length - 1] - labels[0]) / 3600000 : 0;

    overviewTrendChart.data.labels = labels.map((ts) => formatChartTime(ts, spanHours));
    overviewTrendChart.data.datasets.forEach((ds, idx) => {
      const city = PUNJAB_CORE_CITIES[idx];
      const map = state.historySeries[city];
      ds.data = labels.map((ts) => map.get(ts)?.us_aqi ?? null);
    });
    overviewTrendChart.update();

    const msgEl = document.getElementById("overviewTrendMsg");
    if (msgEl) {
      msgEl.textContent = labels.length === 0
        ? "Waiting for hourly history points..."
        : `Showing last ${labels.length} readings across Punjab core stations.`;
    }
  }

  function getHistoryAvailability() {
    const activeCities = CITIES.filter((c) => !state.hiddenCities.has(c));
    const sourceMap = state.analyticsMetric === "trust" ? state.trustSeries : state.historySeries;
    let minTs = Infinity;
    let maxTs = -Infinity;
    let totalPoints = 0;

    activeCities.forEach((c) => {
      sourceMap[c].forEach((_, ts) => {
        totalPoints += 1;
        if (ts < minTs) minTs = ts;
        if (ts > maxTs) maxTs = ts;
      });
    });

    const spanHours = totalPoints > 1 ? (maxTs - minTs) / 3600000 : 0;
    return {
      totalPoints,
      minTs,
      maxTs,
      spanHours,
      has24h: totalPoints > 0,
      has7d: spanHours >= 144,
      has30d: spanHours >= 672,
    };
  }

  function updateTimeRangeAvailabilityUI() {
    const avail = getHistoryAvailability();
    const spanBadge = document.getElementById("historySpanBadge");
    if (spanBadge) {
      if (avail.totalPoints === 0) {
        spanBadge.textContent = "No history loaded";
      } else if (avail.spanHours < 48) {
        spanBadge.textContent = `${avail.spanHours.toFixed(1)}h span available`;
      } else {
        spanBadge.textContent = `${(avail.spanHours / 24).toFixed(1)}d span available`;
      }
    }

    const btn24h = document.querySelector('[data-time-range="24h"]');
    const btn7d = document.querySelector('[data-time-range="7d"]');
    const btn30d = document.querySelector('[data-time-range="30d"]');

    if (btn24h) {
      btn24h.classList.toggle("unavailable", !avail.has24h);
      btn24h.title = avail.has24h ? "Last 24 hours of stored observations" : "No stored data available yet";
    }
    if (btn7d) {
      btn7d.classList.toggle("unavailable", !avail.has7d);
      btn7d.title = avail.has7d
        ? "Last 7 days of stored observations"
        : `Insufficient data (${avail.spanHours.toFixed(1)}h stored; requires multi-day history)`;
    }
    if (btn30d) {
      btn30d.classList.toggle("unavailable", !avail.has30d);
      btn30d.title = avail.has30d
        ? "Up to 500 stored observations within 30 days"
        : `Unavailable (${avail.spanHours.toFixed(1)}h stored; /api/history caps at 500 points)`;
    }

    return avail;
  }

  function showAnalyticsNotice(message) {
    const box = document.getElementById("analyticsNotice");
    const txt = document.getElementById("analyticsNoticeText");
    if (!box || !txt) return;
    if (!message) {
      box.classList.add("hidden");
      txt.textContent = "";
      return;
    }
    txt.textContent = message;
    box.classList.remove("hidden");
  }

  function refreshPrimaryChart() {
    if (!primaryChart) return;
    const activeCities = CITIES.filter((c) => !state.hiddenCities.has(c));
    const sourceMap = state.analyticsMetric === "trust" ? state.trustSeries : state.historySeries;
    const avail = updateTimeRangeAvailabilityUI();

    const tsSet = new Set();
    activeCities.forEach((c) => {
      sourceMap[c].forEach((_, ts) => tsSet.add(ts));
    });
    let labels = Array.from(tsSet).sort((a, b) => a - b);

    if (state.windowMode === "points") {
      labels = labels.slice(-state.maxPoints);
      showAnalyticsNotice(null);
    } else {
      const hoursMap = { "24h": 24, "7d": 24 * 7, "30d": 24 * 30 };
      const windowHours = hoursMap[state.timeRange] || 24;
      const anchor = avail.maxTs > 0 ? avail.maxTs : Date.now();
      const cutoff = anchor - windowHours * 3600000;
      labels = labels.filter((ts) => ts >= cutoff);

      if (state.timeRange === "7d" && !avail.has7d) {
        showAnalyticsNotice(
          `7-Day view limitation: backend currently holds ${avail.spanHours.toFixed(1)} hours of stored data. Showing all available records without fabricating gaps.`
        );
      } else if (state.timeRange === "30d" && !avail.has30d) {
        showAnalyticsNotice(
          `30-Day view limitation: /api/history is capped at 500 points (~20.8 days at hourly cadence) and currently holds ${avail.spanHours.toFixed(1)} hours. Showing real stored points only.`
        );
      } else {
        showAnalyticsNotice(null);
      }
    }

    const spanHours = labels.length > 1 ? (labels[labels.length - 1] - labels[0]) / 3600000 : 0;
    primaryChart.data.labels = labels.map((ts) => formatChartTime(ts, spanHours));

    primaryChart.data.datasets.forEach((ds, idx) => {
      const city = CITIES[idx];
      ds.hidden = state.hiddenCities.has(city);
      const map = sourceMap[city];
      ds.data = labels.map((ts) => {
        const entry = map.get(ts);
        if (!entry) return null;
        if (state.analyticsMetric === "pm25") return entry.pm25 ?? null;
        if (state.analyticsMetric === "trust") return entry.trust_score ?? null;
        return entry.us_aqi ?? null;
      });
    });

    const titleEl = document.getElementById("primaryChartTitle");
    const subEl = document.getElementById("primaryChartSub");
    const msgEl = document.getElementById("chartMsg");

    if (state.analyticsMetric === "aqi") {
      titleEl.textContent = "US AQI Trend";
      subEl.textContent = "Observed hourly values with EPA 150 alert threshold";
      primaryChart.options.scales.y.max = undefined;
      primaryChart.options.scales.y.suggestedMax = 220;
    } else if (state.analyticsMetric === "pm25") {
      titleEl.textContent = "PM2.5 Concentration Trend (µg/m³)";
      subEl.textContent = "Open-Meteo hourly fine particulate concentration";
      primaryChart.options.scales.y.max = undefined;
      primaryChart.options.scales.y.suggestedMax = 120;
    } else {
      titleEl.textContent = "Sensor Trust Score Trend (%)";
      subEl.textContent = "Agreement between local sensor CSV and Open-Meteo baseline";
      primaryChart.options.scales.y.max = 100;
      primaryChart.options.scales.y.suggestedMax = 100;
    }

    if (activeCities.length === 0) {
      msgEl.textContent = "Select at least one city above to display trends.";
    } else if (labels.length === 0) {
      msgEl.textContent = state.analyticsMetric === "trust"
        ? "No sensor trust score history available yet."
        : "No historical readings returned for the selected cities yet.";
    } else {
      msgEl.textContent = `Displaying ${labels.length} timestamped points across ${activeCities.length} station${activeCities.length > 1 ? "s" : ""}.`;
    }

    primaryChart.update();
  }

  function refreshCompareChart() {
    if (!compareChart) return;
    const activeCities = CITIES.filter((c) => !state.hiddenCities.has(c));
    const msgEl = document.getElementById("compareChartMsg");

    compareChart.data.labels = activeCities;
    compareChart.data.datasets[0].data = activeCities.map((c) => state.currentData[c]?.us_aqi ?? null);
    compareChart.data.datasets[1].data = activeCities.map((c) => state.currentData[c]?.pm25 ?? null);
    compareChart.update();

    const hasAny = activeCities.some((c) => state.currentData[c]?.us_aqi != null || state.currentData[c]?.pm25 != null);
    msgEl.textContent = !activeCities.length
      ? "Select cities above to compare readings."
      : !hasAny
        ? "Waiting for latest station readings."
        : "";
  }

  function refreshTrustChart() {
    if (!trustChart) return;
    const activeCities = CITIES.filter((c) => !state.hiddenCities.has(c));
    const tsSet = new Set();
    activeCities.forEach((c) => {
      state.trustSeries[c].forEach((_, ts) => tsSet.add(ts));
    });
    const labels = Array.from(tsSet).sort((a, b) => a - b).slice(-48);
    const spanHours = labels.length > 1 ? (labels[labels.length - 1] - labels[0]) / 3600000 : 0;

    trustChart.data.labels = labels.map((ts) => formatChartTime(ts, spanHours));
    trustChart.data.datasets.forEach((ds, idx) => {
      const city = CITIES[idx];
      ds.hidden = state.hiddenCities.has(city);
      const map = state.trustSeries[city];
      ds.data = labels.map((ts) => (map.has(ts) ? map.get(ts).trust_score : null));
    });
    trustChart.update();

    const msgEl = document.getElementById("trustChartMsg");
    msgEl.textContent = labels.length === 0
      ? "No sensor trust score records in /api/trust yet (generated when sensor CSV batches are processed)."
      : `Showing up to ${labels.length} latest trust evaluations per station.`;
  }

  function refreshAllCharts() {
    refreshOverviewTrendChart();
    refreshPrimaryChart();
    refreshCompareChart();
    refreshTrustChart();
  }

  function renderCityPills() {
    const wrap = document.getElementById("analyticsCityPills");
    if (!wrap) return;
    wrap.innerHTML = "";

    CITIES.forEach((city) => {
      const btn = document.createElement("button");
      btn.type = "button";
      const active = !state.hiddenCities.has(city);
      btn.className = "city-pill" + (active ? " active" : "");
      btn.style.setProperty("--pill-color", CITY_COLORS[city]);
      btn.setAttribute("aria-pressed", String(active));
      btn.innerHTML = `<span class="city-pill-swatch"></span>${escapeHtml(city)}`;
      btn.addEventListener("click", () => {
        toggleCityVisibility(city);
      });
      wrap.appendChild(btn);
    });
  }

  function toggleCityVisibility(city) {
    if (state.hiddenCities.has(city)) {
      state.hiddenCities.delete(city);
    } else {
      state.hiddenCities.add(city);
    }
    renderCityPills();
    refreshAllCharts();
  }

  // ---------- Smart Alert Center ----------
  function detectStuckFromTrustHistory(city) {
    const entries = Array.from(state.trustSeries[city]?.entries() || [])
      .sort((a, b) => b[0] - a[0])
      .slice(0, THRESHOLDS.STUCK_HOURS);
    if (entries.length < THRESHOLDS.STUCK_HOURS) return false;
    const vals = entries.map(([, v]) => v.sensor_pm25);
    if (vals.some((v) => v == null)) return false;
    return vals.every((v) => v === vals[0]);
  }

  function buildAlertRecords() {
    const dedup = new Map();

    // 1. Backend /api/alerts entries enriched with real telemetry
    state.backendAlerts.forEach((a) => {
      const city = a.city;
      const d = state.currentData[city] || {};
      const key = `${a.type}:${city}`;

      if (a.type === "aqi") {
        const isCrit = (d.us_aqi || 0) > THRESHOLDS.AQI_CRITICAL;
        dedup.set(key, {
          id: key,
          category: "aqi",
          city,
          severity: isCrit ? "critical" : "warning",
          title: isCrit ? "Critical Air Quality Alert" : "Elevated AQI Above 150",
          explanation: d.us_aqi != null
            ? `US AQI is ${d.us_aqi} (${d.aqi_category || getCategory(d.us_aqi).label}), exceeding the ${THRESHOLDS.AQI_ALERT} alert threshold.`
            : a.message,
          timestamp: d.observed_at || null,
        });
      } else if (a.type === "sensor") {
        const isStuck = detectStuckFromTrustHistory(city);
        const gapStr = d.gap_pct != null ? `${Number(d.gap_pct).toFixed(1)}%` : null;
        let explanation = a.message;
        let title = "Suspect Sensor Flagged";
        if (isStuck) {
          title = "Suspect Sensor — Stuck Reading";
          explanation = `Sensor reported identical PM2.5 values for ${THRESHOLDS.STUCK_HOURS}+ consecutive hours.`;
        } else if (gapStr && Number(d.gap_pct) > THRESHOLDS.GAP_SUSPECT) {
          title = "Suspect Sensor — High Discrepancy";
          explanation = `Sensor PM2.5 differs from Open-Meteo by ${gapStr} (threshold > ${THRESHOLDS.GAP_SUSPECT}%). Trust score: ${d.trust_score != null ? Math.round(d.trust_score) + "%" : "N/A"}.`;
        }
        dedup.set(key, {
          id: key,
          category: "sensor",
          city,
          severity: "warning",
          title,
          explanation,
          timestamp: d.trust_at || d.observed_at || null,
        });
      } else if (a.type === "smog_trap") {
        dedup.set(key, {
          id: key,
          category: "smog_trap",
          city,
          severity: "warning",
          title: "High Smog Trap Index",
          explanation: d.smog_trap_index != null
            ? `Smog Trap Index is ${Number(d.smog_trap_index).toFixed(1)} (>= ${THRESHOLDS.SMOG_ALERT} stagnation threshold).`
            : a.message,
          timestamp: d.observed_at || null,
        });
      } else {
        dedup.set(key, {
          id: key,
          category: a.type || "general",
          city,
          severity: a.severity === "high" ? "critical" : "warning",
          title: a.message,
          explanation: a.message,
          timestamp: d.observed_at || null,
        });
      }
    });

    // 2. Live telemetry checks from WebSocket / latest data
    CITIES.forEach((city) => {
      const d = state.currentData[city];
      if (!d) return;

      if ((d.us_aqi || 0) > THRESHOLDS.AQI_ALERT && !dedup.has(`aqi:${city}`)) {
        const isCrit = d.us_aqi > THRESHOLDS.AQI_CRITICAL;
        dedup.set(`aqi:${city}`, {
          id: `aqi:${city}`,
          category: "aqi",
          city,
          severity: isCrit ? "critical" : "warning",
          title: isCrit ? "Critical Air Quality Alert" : "Elevated AQI Above 150",
          explanation: `US AQI reached ${d.us_aqi} (${d.aqi_category || getCategory(d.us_aqi).label}), above ${THRESHOLDS.AQI_ALERT}.`,
          timestamp: d.observed_at || null,
        });
      }

      if (d.flag === "suspect" && !dedup.has(`sensor:${city}`)) {
        dedup.set(`sensor:${city}`, {
          id: `sensor:${city}`,
          category: "sensor",
          city,
          severity: "warning",
          title: "Suspect Sensor Flagged",
          explanation: `Trust score ${d.trust_score != null ? Math.round(d.trust_score) + "%" : "low"}; flagged suspect by worker.`,
          timestamp: d.trust_at || d.observed_at || null,
        });
      }

      if ((d.smog_trap_index || 0) >= THRESHOLDS.SMOG_ALERT && !dedup.has(`smog_trap:${city}`)) {
        dedup.set(`smog_trap:${city}`, {
          id: `smog_trap:${city}`,
          category: "smog_trap",
          city,
          severity: "warning",
          title: "High Smog Trap Index",
          explanation: `Smog Trap Index is ${Number(d.smog_trap_index).toFixed(1)} (>= ${THRESHOLDS.SMOG_ALERT}).`,
          timestamp: d.observed_at || null,
        });
      }

      if (d.us_aqi != null && d.trust_score == null) {
        dedup.set(`missing_sensor:${city}`, {
          id: `missing_sensor:${city}`,
          category: "missing_sensor",
          city,
          severity: "info",
          title: "No Sensor CSV Telemetry",
          explanation: `Open-Meteo readings are active, but no matching sensor CSV trust score is recorded for ${city}.`,
          timestamp: d.observed_at || null,
        });
      } else if (d.us_aqi == null) {
        dedup.set(`missing_air:${city}`, {
          id: `missing_air:${city}`,
          category: "missing_air",
          city,
          severity: "info",
          title: "Awaiting Station Readings",
          explanation: `No Open-Meteo air reading is available for ${city} yet.`,
          timestamp: null,
        });
      }

      const hasHazard = (d.us_aqi || 0) > THRESHOLDS.AQI_ALERT || d.flag === "suspect" || (d.smog_trap_index || 0) >= THRESHOLDS.SMOG_ALERT;
      if (!hasHazard && d.us_aqi != null) {
        dedup.set(`healthy:${city}`, {
          id: `healthy:${city}`,
          category: "healthy",
          city,
          severity: "resolved",
          title: "Station Within Thresholds",
          explanation: `US AQI ${d.us_aqi} (${d.aqi_category || getCategory(d.us_aqi).label})${d.trust_score != null ? `, Trust ${Math.round(d.trust_score)}%` : ""}.`,
          timestamp: d.observed_at || null,
        });
      }
    });

    // 3. Ingestion pipeline health from /api/stats
    if (state.stats && state.stats.batches_by_status) {
      const dead = state.stats.batches_by_status.dead || 0;
      const failed = state.stats.batches_by_status.failed || 0;
      if (dead > 0) {
        dedup.set("pipeline:dead", {
          id: "pipeline:dead",
          category: "pipeline",
          city: "Pipeline",
          severity: "warning",
          title: "Dead-Letter Queue Batches Detected",
          explanation: `${dead} batch${dead > 1 ? "es" : ""} moved to dead-letter status after max worker retries.`,
          timestamp: null,
        });
      } else if (failed > 0) {
        dedup.set("pipeline:failed", {
          id: "pipeline:failed",
          category: "pipeline",
          city: "Pipeline",
          severity: "info",
          title: "Retrying Failed Batches",
          explanation: `${failed} batch${failed > 1 ? "es" : ""} recorded a processing failure and may retry.`,
          timestamp: null,
        });
      }
    }

    const sevWeight = { critical: 0, warning: 1, info: 2, resolved: 3 };
    return Array.from(dedup.values()).sort((a, b) => sevWeight[a.severity] - sevWeight[b.severity]);
  }

  function renderAlerts() {
    const listEl = document.getElementById("alerts");
    if (!listEl) return;

    const allRecords = buildAlertRecords();
    const counts = { critical: 0, warning: 0, info: 0, resolved: 0 };
    allRecords.forEach((r) => {
      if (counts[r.severity] != null) counts[r.severity] += 1;
    });

    document.getElementById("cntCritical").textContent = counts.critical;
    document.getElementById("cntWarning").textContent = counts.warning;
    document.getElementById("cntInfo").textContent = counts.info;
    document.getElementById("cntHealthy").textContent = counts.resolved;

    const activeTotal = counts.critical + counts.warning + counts.info;
    const navBadge = document.getElementById("navAlertBadge");
    if (navBadge) {
      navBadge.textContent = activeTotal;
      navBadge.classList.toggle("hidden", activeTotal === 0);
    }

    renderOverviewAlertsSummary();

    const filtered = allRecords.filter((item) => {
      const sevOk = state.alertSeverityFilter === "active"
        ? item.severity !== "resolved"
        : item.severity === state.alertSeverityFilter;
      const cityOk = state.alertCityFilter === "all" || item.city === state.alertCityFilter;
      return sevOk && cityOk;
    });

    listEl.innerHTML = "";
    if (!filtered.length) {
      const li = document.createElement("li");
      li.className = "alert-empty muted";
      li.textContent = state.alertSeverityFilter === "active"
        ? "No active alerts — all monitored stations are within thresholds."
        : "No alerts match the selected severity and city filter.";
      listEl.appendChild(li);
      return;
    }

    const sevLabels = {
      critical: "Critical",
      warning: "Warning",
      info: "Info",
      resolved: "Healthy",
    };

    filtered.forEach((a) => {
      const li = document.createElement("li");
      li.className = `alert-item sev-${a.severity}`;
      li.innerHTML = `
        <div class="alert-top">
          <div class="alert-title-wrap">
            <span class="alert-title">${escapeHtml(a.title)}</span>
            <span class="alert-city-badge">${escapeHtml(a.city)}</span>
          </div>
          <span class="alert-sev-badge ${a.severity}">${escapeHtml(sevLabels[a.severity] || a.severity)}</span>
        </div>
        <p class="alert-desc">${escapeHtml(a.explanation)}</p>
        <div class="alert-meta">
          <span>Rule: ${escapeHtml(a.category.replace("_", " "))}</span>
          <span>${a.timestamp ? escapeHtml(formatTimestamp(a.timestamp)) : "Live check"}</span>
        </div>
      `;
      listEl.appendChild(li);
    });
  }

  // ---------- Drawer Logic ----------
  const drawer = document.getElementById("drawer");
  const backdrop = document.getElementById("drawerBackdrop");
  const closeDrawerBtn = document.getElementById("closeDrawer");
  const drawerContent = document.getElementById("drawerContent");

  function closeDrawer() {
    drawer.classList.remove("open");
    backdrop.classList.remove("open");
    drawer.setAttribute("aria-hidden", "true");
  }

  function openDrawer(city) {
    const d = state.currentData[city] || { city };
    const hasAqi = d.us_aqi != null;
    const cat = getCategory(d.us_aqi);

    let advice = "No air quality reading is currently available for this station.";
    if (hasAqi) {
      advice = "Air quality is satisfactory, and air pollution poses little or no risk.";
      if (d.us_aqi > 50) advice = "Air quality is acceptable. However, unusually sensitive individuals may experience minor symptoms.";
      if (d.us_aqi > 100) advice = "Members of sensitive groups may experience health effects. The general public is less likely to be affected.";
      if (d.us_aqi > 150) advice = "Everyone may begin to experience health effects; members of sensitive groups may experience more serious effects.";
      if (d.us_aqi > 200) advice = "Health alert: everyone may experience more serious health effects. Minimize outdoor exertion.";
    }

    const isHiddenOnChart = state.hiddenCities.has(city);

    drawerContent.innerHTML = `
      <h2 id="drawerCityTitle" style="margin:0 0 4px; font-family:var(--font-display); font-size:26px; font-weight:700; color:${cat.color}">${escapeHtml(city)}</h2>
      <div class="muted" style="margin-bottom:16px">Observed: ${escapeHtml(formatTimestamp(d.observed_at || d.trust_at))}</div>
      <div style="font-family:var(--font-display); font-size:52px; font-weight:700; line-height:1; margin-bottom:6px">${hasAqi ? escapeHtml(d.us_aqi) : "--"}</div>
      <div style="font-size:14px; font-weight:600; color:${cat.color}; margin-bottom:20px">${escapeHtml(d.aqi_category || cat.label)}</div>

      <h3 style="font-size:11px; color:var(--text-muted); text-transform:uppercase; letter-spacing:0.06em; margin:0 0 6px">Health Guidance</h3>
      <p style="font-size:13.5px; line-height:1.55; color:var(--text-secondary); margin:0 0 20px">${escapeHtml(advice)}</p>

      <div class="drawer-stat-grid">
        <div class="drawer-stat">
          <div class="drawer-stat-label">PM2.5 (Open-Meteo)</div>
          <div class="drawer-stat-val">${d.pm25 != null ? escapeHtml(Number(d.pm25).toFixed(1)) + " µg/m³" : "--"}</div>
        </div>
        <div class="drawer-stat">
          <div class="drawer-stat-label">Sensor PM2.5</div>
          <div class="drawer-stat-val">${d.sensor_pm25 != null ? escapeHtml(Number(d.sensor_pm25).toFixed(1)) + " µg/m³" : "--"}</div>
        </div>
        <div class="drawer-stat">
          <div class="drawer-stat-label">Sensor Trust</div>
          <div class="drawer-stat-val">${d.trust_score != null ? Math.round(d.trust_score) + "%" : "--"}</div>
        </div>
        <div class="drawer-stat">
          <div class="drawer-stat-label">Trap Index</div>
          <div class="drawer-stat-val">${d.smog_trap_index != null ? Number(d.smog_trap_index).toFixed(1) : "--"}</div>
        </div>
      </div>

      <button id="drawerToggleChartBtn" type="button" class="btn" style="width:100%; padding:10px; border-color:var(--border-strong); color:var(--text-primary); background:var(--surface-secondary);">
        ${isHiddenOnChart ? "Show on Analytics Charts" : "Hide on Analytics Charts"}
      </button>
    `;

    document.getElementById("drawerToggleChartBtn")?.addEventListener("click", () => {
      toggleCityVisibility(city);
      closeDrawer();
    });

    drawer.classList.add("open");
    backdrop.classList.add("open");
    drawer.setAttribute("aria-hidden", "false");
    closeDrawerBtn.focus();
  }

  closeDrawerBtn.addEventListener("click", closeDrawer);
  backdrop.addEventListener("click", closeDrawer);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (drawer.classList.contains("open")) closeDrawer();
      if (isMobileViewport()) setSidebarOpen(false, { returnFocus: true });
    }
  });

  // ---------- API Data Loading ----------
  function showApiError(show, detail) {
    const banner = document.getElementById("apiErrorBanner");
    const detailEl = document.getElementById("apiErrorDetail");
    if (!banner) return;
    banner.classList.toggle("hidden", !show);
    if (detail && detailEl) detailEl.textContent = detail;
  }

  async function fetchJson(url) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    return res.json();
  }

  async function loadAlertsAndStats() {
    const [alertsRes, statsRes] = await Promise.allSettled([
      fetchJson("/api/alerts"),
      fetchJson("/api/stats"),
    ]);

    if (alertsRes.status === "fulfilled" && Array.isArray(alertsRes.value)) {
      state.backendAlerts = alertsRes.value;
    }
    if (statsRes.status === "fulfilled" && statsRes.value) {
      state.stats = statsRes.value;
    }

    renderAlerts();
    updateKPIs();
  }

  function scheduleAlerts() {
    clearTimeout(state.alertTimer);
    state.alertTimer = setTimeout(loadAlertsAndStats, 900);
  }

  async function loadAllData() {
    const mapLoading = document.getElementById("mapLoading");
    const mapEmptyError = document.getElementById("mapEmptyError");
    const refreshBtn = document.getElementById("refreshAllBtn");
    refreshBtn?.classList.add("spinning");
    if (!state.hasLoadedInitial) {
      setLoadingSkeletons(true);
    }

    try {
      const latest = await fetchJson("/api/latest");
      state.apiHealthy = true;
      state.hasLoadedInitial = true;
      showApiError(false);
      mapLoading?.classList.add("hidden");

      if (!Array.isArray(latest) || latest.length === 0) {
        if (mapEmptyError) {
          document.getElementById("mapEmptyErrorText").textContent = "No station telemetry available from /api/latest yet.";
          mapEmptyError.classList.remove("hidden");
        }
      } else {
        mapEmptyError?.classList.add("hidden");
        latest.forEach((row) => mergeTelemetry(row, false));

        if (!state.selectedMapCity) {
          const withData = latest.filter((r) => r.us_aqi != null).sort((a, b) => b.us_aqi - a.us_aqi);
          selectMapCity((withData[0] || latest[0]).city, false);
        } else {
          renderMapInspector(state.selectedMapCity);
        }
      }
    } catch (err) {
      console.error("latest failed", err);
      state.apiHealthy = false;
      mapLoading?.classList.add("hidden");
      showApiError(true, "Could not load /api/latest. Retrying via live WebSocket or click Retry.");
      if (mapEmptyError && Object.keys(state.currentData).length === 0) {
        document.getElementById("mapEmptyErrorText").textContent = "Unable to load station telemetry from API.";
        mapEmptyError.classList.remove("hidden");
      }
    } finally {
      setLoadingSkeletons(false);
    }

    await Promise.all(
      CITIES.map(async (city) => {
        const [histRes, trustRes] = await Promise.allSettled([
          fetchJson(`/api/history?city=${encodeURIComponent(city)}&limit=500`),
          fetchJson(`/api/trust?city=${encodeURIComponent(city)}&limit=500`),
        ]);
        if (histRes.status === "fulfilled" && Array.isArray(histRes.value)) {
          histRes.value.forEach((r) => addHistoryPoint(city, r.observed_at, r.us_aqi, r.pm25));
        }
        if (trustRes.status === "fulfilled" && Array.isArray(trustRes.value)) {
          trustRes.value.forEach((r) => addTrustPoint(city, r.observed_at, r));
        }
      })
    );

    refreshAllCharts();
    await loadAlertsAndStats();
    refreshBtn?.classList.remove("spinning");
  }

  // ---------- WebSocket Management (Single-Connection Safe) ----------
  const dot = document.getElementById("dot");
  const liveText = document.getElementById("liveText");

  function setLiveStatus(cls, text) {
    if (dot) dot.className = "dot " + cls;
    if (liveText) liveText.textContent = text;
  }

  function connectWebSocket() {
    if (state.ws && (state.ws.readyState === WebSocket.OPEN || state.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    clearTimeout(state.wsReconnectTimer);
    setLiveStatus("wait", "Connecting...");

    const proto = location.protocol === "https:" ? "wss://" : "ws://";
    const ws = new WebSocket(proto + location.host + "/ws");
    state.ws = ws;

    ws.onopen = () => {
      state.wsRetryMs = 1000;
      setLiveStatus("on", "Live mode");
    };

    ws.onmessage = (ev) => {
      try {
        const d = JSON.parse(ev.data);
        mergeTelemetry(d, true);
        const pm25Point = d.source === "open_meteo" ? d.pm25 : state.currentData[d.city]?.pm25;
        addHistoryPoint(d.city, d.observed_at, d.us_aqi, pm25Point);
        if (d.trust_score != null) {
          addTrustPoint(d.city, d.observed_at, {
            trust_score: d.trust_score,
            sensor_pm25: d.pm25,
            flag: d.flag,
          });
        }
        refreshAllCharts();
        renderAlerts();
        scheduleAlerts();
      } catch (err) {
        console.error("bad ws event", err);
      }
    };

    ws.onclose = () => {
      if (state.ws === ws) state.ws = null;
      setLiveStatus("wait", "Reconnecting...");
      state.wsReconnectTimer = setTimeout(connectWebSocket, state.wsRetryMs);
      state.wsRetryMs = Math.min(state.wsRetryMs * 2, 15000);
    };

    ws.onerror = () => {
      ws.close();
    };
  }

  // ---------- Event Wiring ----------
  let eventsBound = false;

  function bindEvents() {
    if (eventsBound) return;
    eventsBound = true;

    // Sidebar Navigation, Keyboard Navigation & View Switching
    const navLinks = Array.from(document.querySelectorAll(".sidebar-nav .nav-link"));
    navLinks.forEach((link, idx) => {
      link.addEventListener("click", (e) => {
        e.preventDefault();
        navigateTo(link.dataset.view);
      });
      link.addEventListener("keydown", (e) => {
        if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Home" || e.key === "End") {
          e.preventDefault();
          const nextIdx =
            e.key === "ArrowDown" ? (idx + 1) % navLinks.length
              : e.key === "ArrowUp" ? (idx - 1 + navLinks.length) % navLinks.length
              : e.key === "Home" ? 0
              : navLinks.length - 1;
          navLinks[nextIdx]?.focus();
        }
      });
    });

    // Quick view-switch buttons inside Overview
    document.querySelectorAll("[data-go-view]").forEach((btn) => {
      btn.addEventListener("click", () => {
        navigateTo(btn.getAttribute("data-go-view"));
      });
    });

    // Browser Back/Forward & Hash changes (deduplicate when both popstate & hashchange fire)
    const handleRouteChange = () => {
      const nextView = parseViewFromHash();
      if (state.activeView !== nextView || document.querySelectorAll(".sidebar-nav .nav-link.active").length !== 1) {
        navigateTo(nextView, { pushHistory: false });
      } else {
        setActiveNavItem(nextView);
      }
    };
    window.addEventListener("popstate", handleRouteChange);
    window.addEventListener("hashchange", handleRouteChange);

    // Responsive Sidebar Toggle (Desktop Collapse/Expand + Mobile Drawer)
    document.getElementById("sidebarToggleBtn")?.addEventListener("click", toggleSidebar);
    document.getElementById("sidebarCloseBtn")?.addEventListener("click", () => setSidebarOpen(false, { returnFocus: true }));
    document.getElementById("sidebarBackdrop")?.addEventListener("click", () => setSidebarOpen(false));
    document.getElementById("sidebar")?.addEventListener("transitionend", (e) => {
      if (e.propertyName === "width" && !isMobileViewport()) {
        resizeActiveVisuals();
      }
    });

    // Overview Filter & Sort
    document.querySelectorAll(".filter-group .btn").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        document.querySelectorAll(".filter-group .btn").forEach((b) => b.classList.remove("active"));
        e.currentTarget.classList.add("active");
        state.currentFilter = e.currentTarget.dataset.filter;
        updateCardsOrderAndFilter();
      });
    });

    document.querySelectorAll(".sort-group .btn").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        document.querySelectorAll(".sort-group .btn").forEach((b) => b.classList.remove("active"));
        e.currentTarget.classList.add("active");
        state.currentSort = e.currentTarget.dataset.sort;
        updateCardsOrderAndFilter();
      });
    });

    // Map Controls
    document.getElementById("mapFocusPunjabBtn")?.addEventListener("click", focusPunjabMap);
    document.getElementById("mapFitAllBtn")?.addEventListener("click", fitAllStationsMap);

    // Analytics Controls
    document.querySelectorAll("[data-metric]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        document.querySelectorAll("[data-metric]").forEach((b) => b.classList.remove("active"));
        e.currentTarget.classList.add("active");
        state.analyticsMetric = e.currentTarget.dataset.metric;
        refreshPrimaryChart();
      });
    });

    document.querySelectorAll(".range-group .btn-small").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        document.querySelectorAll(".range-group .btn-small, .time-range-group .btn-small")
          .forEach((b) => b.classList.remove("active"));
        e.currentTarget.classList.add("active");
        state.windowMode = "points";
        state.maxPoints = parseInt(e.currentTarget.dataset.range, 10) || 30;
        refreshPrimaryChart();
      });
    });

    document.querySelectorAll(".time-range-group .btn-small").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        document.querySelectorAll(".range-group .btn-small, .time-range-group .btn-small")
          .forEach((b) => b.classList.remove("active"));
        e.currentTarget.classList.add("active");
        state.windowMode = "time";
        state.timeRange = e.currentTarget.dataset.timeRange;
        refreshPrimaryChart();
      });
    });

    document.getElementById("selectAllCitiesBtn")?.addEventListener("click", () => {
      state.hiddenCities.clear();
      renderCityPills();
      refreshAllCharts();
    });

    document.getElementById("selectPunjabCitiesBtn")?.addEventListener("click", () => {
      state.hiddenCities.clear();
      CITIES.forEach((c) => {
        if (!PUNJAB_CORE_CITIES.includes(c)) state.hiddenCities.add(c);
      });
      renderCityPills();
      refreshAllCharts();
    });

    // Alert Center Controls
    const citySelect = document.getElementById("alertCityFilter");
    if (citySelect) {
      CITIES.forEach((c) => {
        const opt = document.createElement("option");
        opt.value = c;
        opt.textContent = c;
        citySelect.appendChild(opt);
      });
      citySelect.addEventListener("change", (e) => {
        state.alertCityFilter = e.target.value;
        renderAlerts();
      });
    }

    document.querySelectorAll("[data-alert-sev]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        document.querySelectorAll("[data-alert-sev]").forEach((b) => b.classList.remove("active"));
        e.currentTarget.classList.add("active");
        state.alertSeverityFilter = e.currentTarget.dataset.alertSev;
        renderAlerts();
      });
    });

    document.getElementById("refreshAllBtn")?.addEventListener("click", loadAllData);
    document.getElementById("retryInitBtn")?.addEventListener("click", loadAllData);

    // Sync responsive layout, chart sizing, and Leaflet map tiles on viewport resize
    let resizeTimer = null;
    window.addEventListener("resize", () => {
      syncSidebarA11y();
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(resizeActiveVisuals, 150);
    });
  }

  // ---------- Init ----------
  async function init() {
    const initialView = parseViewFromHash();
    state.activeView = initialView;
    setActiveNavItem(initialView);
    syncActiveViewPanel(initialView);

    buildCardsSkeleton();
    renderOverviewSpatialPreview();
    renderOverviewSensorHealth();
    renderOverviewAlertsSummary();
    renderCityPills();
    bindEvents();
    syncSidebarA11y();
    buildCharts();
    initMap();
    navigateTo(initialView, { pushHistory: false });
    connectWebSocket();
    await loadAllData();
  }

  init();
})();
