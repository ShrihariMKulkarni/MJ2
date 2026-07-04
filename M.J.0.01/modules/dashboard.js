/**
 * JARVIS AI OS — Dashboard Module
 * Real-time dashboard widgets: clock, weather, system stats, calendar, goals.
 * System stats now use real browser APIs where available.
 */

import { formatTime, formatDate, animateValue } from "./utils.js";
import * as State from "./state.js";

let clockInterval = null;

/**
 * Initialize all dashboard widgets.
 */
export function init() {
  initClock();
  initWeather();
  initSystemStats();
  initMarket();
  initGoals();
  startLiveUpdates();
}

// ─── Clock ───

function initClock() {
  updateClock();
  clockInterval = setInterval(updateClock, 1000);
}

function updateClock() {
  const now = new Date();
  const timeEl = document.getElementById("hud-time");
  const dateEl = document.getElementById("hud-date");
  if (timeEl) timeEl.textContent = formatTime(now);
  if (dateEl) dateEl.textContent = formatDate(now);
}

// ─── Weather ───

function initWeather() {
  const weather = State.get("weather");
  updateWeatherDisplay(weather);

  State.subscribe("weather", (w) => updateWeatherDisplay(w));
}

function updateWeatherDisplay(w) {
  const el = document.getElementById("weather-panel");
  if (!el) return;
  el.querySelector(".weather-icon").textContent = w.icon;
  el.querySelector(".weather-temp").textContent = `${w.temp}°C`;
  el.querySelector(".weather-condition").textContent = w.condition;
  el.querySelector(".weather-details").innerHTML =
    `<span>💧 ${w.humidity}%</span><span>💨 ${w.wind} km/h</span>`;
}

// ─── Real System Stats (from Server) ───

let serverStatsInterval = null;

async function initSystemStats() {
  // Initial render with defaults
  updateSystemStatsDisplay();

  // Subscribe to state changes
  State.subscribe("system", () => updateSystemStatsDisplay());

  // Poll real stats from the execution server
  fetchServerStats();
  serverStatsInterval = setInterval(fetchServerStats, 3000);

  // Real Battery API as a fallback if server doesn't report battery
  await initBattery();
}

/**
 * Fetch real system stats from the JARVIS execution server.
 */
async function fetchServerStats() {
  try {
    const serverUrl = localStorage.getItem("jarvis_server_url") || "http://localhost:3001";
    const response = await fetch(`${serverUrl}/api/system/stats`, { signal: AbortSignal.timeout(2000) });
    if (!response.ok) return;

    const data = await response.json();

    State.update("system", {
      cpu: Math.round(data.cpu?.usage || 0),
      ram: Math.round(data.memory?.usagePercent || 0),
      battery: data.battery?.hasBattery ? data.battery.percent : State.get("system").battery,
      gpu: data.gpu?.utilizationPercent || 0,
      disk: Math.round(data.disk?.usagePercent || 0),
      netDown: data.network?.downloadBytesPerSec || 0,
      netUp: data.network?.uploadBytesPerSec || 0,
    });
  } catch {
    // Server offline — keep existing values
  }
}

/**
 * Initialize Battery Status API as a local fallback.
 */
async function initBattery() {
  try {
    if ("getBattery" in navigator) {
      const bm = await navigator.getBattery();
      const level = Math.round(bm.level * 100);
      State.update("system", { battery: level });

      bm.addEventListener("levelchange", () => {
        State.update("system", { battery: Math.round(bm.level * 100) });
      });
    }
  } catch {
    // Battery API unavailable
  }
}

/**
 * Render the system stats display with real values.
 */
function updateSystemStatsDisplay() {
  const sys = State.get("system");
  renderCircularProgress("stat-cpu", sys.cpu, "CPU");
  renderCircularProgress("stat-ram", sys.ram, "RAM");
  renderCircularProgress("stat-battery", sys.battery, "BAT");

  const onlineEl = document.getElementById("stat-online");
  if (onlineEl) {
    const isOnline = navigator.onLine;
    State.update("system", { online: isOnline });
    onlineEl.className = `online-indicator ${isOnline ? "online" : "offline"}`;
    onlineEl.textContent = isOnline ? "● ONLINE" : "○ OFFLINE";
  }
}

function renderCircularProgress(id, value, label) {
  const el = document.getElementById(id);
  if (!el) return;
  const pct = Math.round(value);
  const circumference = 2 * Math.PI * 28;
  const offset = circumference - (pct / 100) * circumference;
  const hue = pct > 80 ? 0 : pct > 60 ? 40 : 185;

  el.innerHTML = `
    <svg viewBox="0 0 64 64" class="stat-ring">
      <circle cx="32" cy="32" r="28" class="stat-ring-bg"/>
      <circle cx="32" cy="32" r="28" class="stat-ring-fill"
        style="stroke-dasharray:${circumference};stroke-dashoffset:${offset};stroke:hsl(${hue},100%,65%)"
        transform="rotate(-90 32 32)"/>
    </svg>
    <div class="stat-value">${pct}%</div>
    <div class="stat-label">${label}</div>
  `;
}

// ─── Stock Market Dashboard ───

let marketInterval = null;

const MARKET_INDICES = [
  { symbol: "^NSEI", name: "NIFTY 50" },
  { symbol: "^BSESN", name: "SENSEX" },
  { symbol: "^GSPC", name: "S&P 500" },
  { symbol: "^IXIC", name: "NASDAQ" },
];

function initMarket() {
  fetchMarketData();
  marketInterval = setInterval(fetchMarketData, 60000); // Refresh every 60s
}

async function fetchMarketData() {
  const el = document.getElementById("market-indices");
  const statusEl = document.getElementById("market-status");
  if (!el) return;

  try {
    // Use server-side proxy to avoid CORS
    const serverUrl = localStorage.getItem("jarvis_server_url") || "http://localhost:3001";
    const response = await fetch(`${serverUrl}/api/utils/market`, {
      signal: AbortSignal.timeout(5000),
    }).catch(() => null);

    if (response && response.ok) {
      const data = await response.json();
      if (data.indices && data.indices.length > 0) {
        renderMarketData(data.indices);
        if (statusEl) {
          statusEl.textContent = data.marketOpen ? "● LIVE" : "○ CLOSED";
          statusEl.style.color = data.marketOpen ? "var(--glow-green, #00e676)" : "var(--glow-cyan, #00d4ff)";
        }
        return;
      }
    }
  } catch { /* fallback below */ }

  // Fallback: show placeholder
  el.innerHTML = MARKET_INDICES.map(idx => `
    <div class="market-index">
      <div class="market-name">${idx.name}</div>
      <div class="market-price" style="color: var(--glow-cyan, #00d4ff)">—</div>
      <div class="market-change">Offline</div>
    </div>
  `).join("");

  if (statusEl) {
    statusEl.textContent = "○ OFFLINE";
    statusEl.style.color = "var(--text-dim, #556)";
  }
}

function renderMarketData(indices) {
  const el = document.getElementById("market-indices");
  if (!el) return;

  el.innerHTML = indices.map(idx => {
    const changeColor = idx.changePercent >= 0 ? "var(--glow-green, #00e676)" : "#ff5252";
    const arrow = idx.changePercent >= 0 ? "▲" : "▼";
    return `
      <div class="market-index">
        <div class="market-name">${idx.name}</div>
        <div class="market-price">${typeof idx.price === "number" ? idx.price.toLocaleString("en-IN", { maximumFractionDigits: 1 }) : "—"}</div>
        <div class="market-change" style="color: ${changeColor}">
          ${arrow} ${Math.abs(idx.changePercent || 0).toFixed(2)}%
        </div>
      </div>
    `;
  }).join("");
}

// ─── Goals ───

function initGoals() {
  renderGoals();
  State.subscribe("goals", renderGoals);
}

function renderGoals() {
  const goals = State.get("goals");
  const el = document.getElementById("goals-list");
  if (!el) return;

  el.innerHTML = goals
    .map((goal) => {
      const pct = Math.round((goal.current / goal.target) * 100);
      return `
      <div class="goal-item" id="goal-${goal.id}">
        <div class="goal-header">
          <span class="goal-label">${goal.label}</span>
          <span class="goal-progress-text">${goal.current}/${goal.target}${goal.unit ? " " + goal.unit : ""}</span>
        </div>
        <div class="goal-bar">
          <div class="goal-bar-fill" style="width:${pct}%"></div>
        </div>
      </div>
    `;
    })
    .join("");
}

// ─── Live Updates ───

function startLiveUpdates() {
  // Listen for online/offline changes
  window.addEventListener("online", () => State.update("system", { online: true }));
  window.addEventListener("offline", () => State.update("system", { online: false }));
}

/**
 * Cleanup intervals on destroy.
 */
export function destroy() {
  clearInterval(clockInterval);
  clearInterval(serverStatsInterval);
}
