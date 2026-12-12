(() => {
  const API_SERVERS = [
    "https://de1.api.radio-browser.info/json",
    "https://nl1.api.radio-browser.info/json",
    "https://at1.api.radio-browser.info/json",
    "https://all.api.radio-browser.info/json"
  ];
  const TUNEPING_API = "https://api.tuneping.com/v1";
  const FAVORITES_KEY = "neradio-favorites";
  const CLOUD_FAV_META_KEY = "neradio_fav_meta";
  const CLOUD_FAV_CHUNK_PREFIX = "neradio_fav_c_";
  const CLOUD_CHUNK_SAFE_LEN = 3800;
  const VOLUME_KEY = "neradio-volume";

  // Опционально: укажи "https://t.me/<bot_username>/<app_name>", если нужно формировать t.me ссылки с startapp
  const BOT_MINIAPP_URL = "";

  const audio = document.getElementById("audio");
  const list = document.getElementById("stationList");
  const searchInput = document.getElementById("searchInput");
  const clearSearchBtn = document.getElementById("clearSearch");
  const countrySelect = document.getElementById("countrySelect");
  const genreSelect = document.getElementById("genreSelect");
  const loadMore = document.getElementById("loadMore");
  const volumeSlider = document.getElementById("volumeSlider");
  const volumeValue = document.getElementById("volumeValue");

  const tg = window.Telegram?.WebApp || null;

  const state = {
    stations: [],
    playlist: [],
    current: null,
    status: "idle", // "idle" | "loading" | "playing" | "paused" | "error"
    trackTitle: "",
    offset: 0,
    limit: 30,
    view: "all",
    loading: false
  };

  let favorites = new Set();
  let activeApiIndex = 0;
  let searchTimer = null;
  let toastTimer = null;
  let pendingLoad = false;
  let pendingReset = false;
  let trackPollTimer = null;
  let trackPollStation = null;
  let trackRequestId = 0;

  const $ = id => document.getElementById(id);

  const esc = value =>
    String(value ?? "").replace(/[&<>"']/g, c => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;"
    }[c]));

  function safeImageUrl(rawUrl) {
    if (!rawUrl) return "";
    try {
      const parsed = new URL(String(rawUrl).trim());
      if (parsed.protocol === "https:") return parsed.href;
      if (parsed.protocol === "http:") {
        parsed.protocol = "https:";
        return parsed.href;
      }
      return "";
    } catch {
      return "";
    }
  }

  function isInsecureHttpStream(url) {
    return window.location.protocol === "https:" && /^http:\/\//i.test(String(url || "").trim());
  }

  function haptic(type = "light") {
    try {
      if (tg?.HapticFeedback) {
        if (type === "error" || type === "success" || type === "warning") {
          tg.HapticFeedback.notificationOccurred(type);
        } else {
          tg.HapticFeedback.impactOccurred(type);
        }
      }
    } catch {}
  }

  function syncTelegramSwipeGuards() {
    if (!tg) return;
    const activePlayback = state.status === "playing" || state.status === "loading";
    try {
      if (typeof tg.enableClosingConfirmation === "function" && typeof tg.disableClosingConfirmation === "function") {
        if (activePlayback) tg.enableClosingConfirmation();
        else tg.disableClosingConfirmation();
      }
      if (activePlayback && typeof tg.disableVerticalSwipes === "function") {
        tg.disableVerticalSwipes();
      } else if (!activePlayback && typeof tg.enableVerticalSwipes === "function") {
        tg.enableVerticalSwipes();
      }
    } catch {}
  }

  function initTelegram() {
    if (!tg) return;
    document.documentElement.classList.add("is-telegram");
    try {
      tg.ready();
      tg.expand();
      if (typeof tg.setHeaderColor === "function") tg.setHeaderColor("#101713");
      if (typeof tg.setBackgroundColor === "function") tg.setBackgroundColor("#101713");
    } catch (e) {
      console.warn("Telegram WebApp init warning:", e);
    }
    syncTelegramSwipeGuards();
  }

  function loadLocalFavorites() {
    try {
      const parsed = JSON.parse(localStorage.getItem(FAVORITES_KEY) || "[]");
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  function cloudGetItem(key) {
    return new Promise(resolve => {
      if (!tg?.CloudStorage) return resolve(null);
      try {
        tg.CloudStorage.getItem(key, (err, value) => {
          resolve(!err && typeof value === "string" ? value : null);
        });
      } catch {
        resolve(null);
      }
    });
  }

  function cloudSetItem(key, value) {
    return new Promise(resolve => {
      if (!tg?.CloudStorage) return resolve(false);
      try {
        tg.CloudStorage.setItem(key, value, err => resolve(!err));
      } catch {
        resolve(false);
      }
    });
  }

  function cloudRemoveItems(keys) {
    return new Promise(resolve => {
      if (!tg?.CloudStorage || !keys.length) return resolve();
      try {
        if (typeof tg.CloudStorage.removeItems === "function") {
          tg.CloudStorage.removeItems(keys, () => resolve());
        } else {
          Promise.all(
            keys.map(k => new Promise(r => tg.CloudStorage.removeItem(k, () => r())))
          ).then(() => resolve());
        }
      } catch {
        resolve();
      }
    });
  }

  function splitIntoChunks(items, maxLen) {
    const chunks = [];
    let current = [];
    for (const item of items) {
      const candidate = [...current, item];
      if (JSON.stringify(candidate).length > maxLen && current.length > 0) {
        chunks.push(JSON.stringify(current));
        current = [item];
      } else {
        current = candidate;
      }
    }
    if (current.length) chunks.push(JSON.stringify(current));
    return chunks;
  }

  async function loadCloudFavorites() {
    if (!tg?.CloudStorage) return [];
    const metaRaw = await cloudGetItem(CLOUD_FAV_META_KEY);
    if (metaRaw) {
      try {
        const meta = JSON.parse(metaRaw);
        const count = Number(meta?.chunks || 0);
        if (Number.isInteger(count) && count > 0) {
          const collected = [];
          for (let i = 0; i < count; i++) {
            const part = await cloudGetItem(`${CLOUD_FAV_CHUNK_PREFIX}${i}`);
            if (part) {
              const arr = JSON.parse(part);
              if (Array.isArray(arr)) collected.push(...arr);
            }
          }
          return collected;
        }
      } catch {}
    }

    const legacyRaw = await cloudGetItem(FAVORITES_KEY);
    if (legacyRaw) {
      try {
        const arr = JSON.parse(legacyRaw);
        if (Array.isArray(arr)) return arr;
      } catch {}
    }
    return [];
  }

  async function saveCloudFavorites(items) {
    if (!tg?.CloudStorage) return;
    const chunks = splitIntoChunks(items, CLOUD_CHUNK_SAFE_LEN);
    const prevMetaRaw = await cloudGetItem(CLOUD_FAV_META_KEY);
    let prevCount = 0;
    if (prevMetaRaw) {
      try {
        prevCount = Number(JSON.parse(prevMetaRaw)?.chunks || 0) || 0;
      } catch {}
    }

    for (let i = 0; i < chunks.length; i++) {
      await cloudSetItem(`${CLOUD_FAV_CHUNK_PREFIX}${i}`, chunks[i]);
    }
    await cloudSetItem(CLOUD_FAV_META_KEY, JSON.stringify({ chunks: chunks.length, updatedAt: Date.now() }));

    if (prevCount > chunks.length) {
      const extraKeys = [];
      for (let i = chunks.length; i < prevCount; i++) {
        extraKeys.push(`${CLOUD_FAV_CHUNK_PREFIX}${i}`);
      }
      await cloudRemoveItems(extraKeys);
    }
  }

  async function loadFavorites() {
    const localIds = loadLocalFavorites();
    favorites = new Set(localIds);
    if (!tg?.CloudStorage) return;

    const cloudIds = await loadCloudFavorites();
    if (cloudIds.length) {
      favorites = new Set([...favorites, ...cloudIds]);
      try {
        localStorage.setItem(FAVORITES_KEY, JSON.stringify([...favorites]));
      } catch {}
    } else if (localIds.length) {
      await saveCloudFavorites([...favorites]);
    }
  }

  function saveFavorites() {
    const items = [...favorites];
    const serialized = JSON.stringify(items);
    let localOk = false;
    try {
      localStorage.setItem(FAVORITES_KEY, serialized);
      localOk = true;
    } catch (e) {
      console.warn("Не удалось сохранить избранное в localStorage", e);
    }

    if (tg?.CloudStorage) {
      saveCloudFavorites(items).catch(e =>
        console.warn("Не удалось сохранить избранное в Telegram CloudStorage", e)
      );
    }
    return localOk;
  }

  function initVolume() {
    let saved = 100;
    try {
      const raw = Number(localStorage.getItem(VOLUME_KEY));
      if (Number.isFinite(raw) && raw >= 0 && raw <= 100) saved = raw;
    } catch {}
    volumeSlider.value = String(saved);
    volumeValue.textContent = saved + "%";
    audio.volume = saved / 100;

    volumeSlider.addEventListener("input", () => {
      const val = Number(volumeSlider.value);
      audio.volume = val / 100;
      volumeValue.textContent = val + "%";
      try {
        localStorage.setItem(VOLUME_KEY, String(val));
      } catch {}
    });
  }

  async function api(path) {
    let lastError = null;
    for (let i = 0; i < API_SERVERS.length; i++) {
      const idx = (activeApiIndex + i) % API_SERVERS.length;
      try {
        const response = await fetch(API_SERVERS[idx] + path);
        if (!response.ok) throw new Error("Radio Browser HTTP " + response.status);
        activeApiIndex = idx;
        return await response.json();
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError || new Error("Radio Browser API недоступен");
  }

  function toast(message) {
    const el = $("toast");
    el.textContent = message;
    el.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove("show"), 2600);
  }

  function stationId(s) {
    return s.stationuuid || s.url_resolved || s.url;
  }

  function stationMeta(s) {
    return [s.country, s.tags].filter(Boolean).join(" · ") || "Интернет-радио";
  }

  function buildShareLink(station) {
    const id = encodeURIComponent(stationId(station));
    if (tg && BOT_MINIAPP_URL) {
      const sep = BOT_MINIAPP_URL.includes("?") ? "&" : "?";
      return `${BOT_MINIAPP_URL}${sep}startapp=${id}`;
    }
    const url = new URL(window.location.href);
    url.searchParams.set("station", stationId(station));
    return url.toString();
  }

  async function copyToClipboard(text) {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {}
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }

  async function shareStation(station) {
    if (!station) {
      toast("Сначала выбери станцию");
      return;
    }
    haptic("light");
    const link = buildShareLink(station);
    const shareText = `Слушаю «${station.name || "радиостанцию"}» в неРадио`;

    if (tg && typeof tg.openTelegramLink === "function" && BOT_MINIAPP_URL) {
      const shareUrl = `https://t.me/share/url?url=${encodeURIComponent(link)}&text=${encodeURIComponent(shareText)}`;
      tg.openTelegramLink(shareUrl);
      return;
    }

    if (navigator.share) {
      try {
        await navigator.share({ title: "неРадио", text: shareText, url: link });
        return;
      } catch (err) {
        if (err?.name === "AbortError") return;
      }
    }

    const copied = await copyToClipboard(link);
    toast(copied ? "Ссылка на станцию скопирована" : link);
  }

  function getSharedStationParam() {
    const startParam = tg?.initDataUnsafe?.start_param;
    if (startParam && String(startParam).trim()) {
      return String(startParam).trim();
    }
    try {
      const params = new URLSearchParams(window.location.search);
      const qStation = params.get("station") || params.get("tgWebAppStartParam");
      if (qStation && qStation.trim()) return qStation.trim();
    } catch {}
    return "";
  }

  async function handleSharedStationOnLaunch() {
    const sharedId = getSharedStationParam();
    if (!sharedId) return;

    try {
      const byUuid = await api("/stations/byuuid?uuids=" + encodeURIComponent(sharedId));
      const found = Array.isArray(byUuid) && byUuid.length ? byUuid[0] : null;
      if (found) {
        state.current = found;
        state.status = "paused";
        state.playlist = [found, ...state.playlist];
        setTrackInfo("Нажми Play, чтобы включить эфир");
        updatePlayer();
        toast(`Открыта станция: ${found.name || "Без названия"}`);
        try {
          await playStation(found);
        } catch {}
      }
    } catch (e) {
      console.warn("Не удалось загрузить станцию по ссылке:", e);
    }
  }

  function updateMediaSession() {
    if (!("mediaSession" in navigator) || !state.current) return;
    try {
      const logoUrl = safeImageUrl(state.current.favicon);
      navigator.mediaSession.metadata = new MediaMetadata({
        title: state.trackTitle || state.current.name || "неРадио",
        artist: state.trackTitle ? state.current.name : (state.current.country || "Интернет-радио"),
        album: "неРадио",
        artwork: logoUrl ? [{ src: logoUrl, sizes: "256x256", type: "image/png" }] : []
      });
      navigator.mediaSession.playbackState = state.status === "playing" ? "playing" : "paused";
    } catch {}
  }

  function setupMediaSessionHandlers() {
    if (!("mediaSession" in navigator)) return;
    const handlers = [
      ["play", () => { if (state.current) audio.play().catch(() => {}); }],
      ["pause", () => audio.pause()],
      ["previoustrack", () => stepStation(-1)],
      ["nexttrack", () => stepStation(1)]
    ];
    for (const [action, fn] of handlers) {
      try { navigator.mediaSession.setActionHandler(action, fn); } catch {}
    }
  }

  async function loadFilters() {
    const [countriesResult, tagsResult] = await Promise.allSettled([
      api("/countries?order=stationcount&reverse=true"),
      api("/tags?limit=100&order=stationcount&reverse=true")
    ]);

    if (countriesResult.status === "fulfilled") {
      countriesResult.value
        .filter(c => c.name && c.stationcount > 0)
        .forEach(c => {
          const o = document.createElement("option");
          o.value = c.name;
          o.textContent = `${c.name} (${c.stationcount})`;
          countrySelect.append(o);
        });
    } else {
      console.warn("Не удалось загрузить список стран", countriesResult.reason);
    }

    if (tagsResult.status === "fulfilled") {
      tagsResult.value
        .filter(t => t.name && t.stationcount > 5)
        .slice(0, 70)
        .forEach(t => {
          const o = document.createElement("option");
          o.value = t.name;
          o.textContent = t.name;
          genreSelect.append(o);
        });
    } else {
      console.warn("Не удалось загрузить список жанров", tagsResult.reason);
    }
  }

  async function loadStations(reset = true) {
    if (state.loading) {
      pendingLoad = true;
      pendingReset = pendingReset || reset;
      return;
    }
    state.loading = true;

    if (reset) {
      list.innerHTML = '<div class="loading-state"><span class="loader"></span><span>Загружаем радиостанции...</span></div>';
    }
    loadMore.classList.add("hidden");

    try {
      let results = [];
      if (state.view === "favorites") {
        const ids = [...favorites];
        if (ids.length) {
          results = await api("/stations/byuuid?uuids=" + encodeURIComponent(ids.join(",")));
        }
        state.stations = results || [];
      } else {
        if (reset) state.offset = 0;
        const p = new URLSearchParams({
          limit: String(state.limit),
          offset: String(state.offset),
          order: "clickcount",
          reverse: "true",
          hidebroken: "true"
        });
        if (searchInput.value.trim()) p.set("name", searchInput.value.trim());
        if (countrySelect.value) p.set("country", countrySelect.value);
        if (genreSelect.value) p.set("tag", genreSelect.value);

        results = await api("/stations/search?" + p);
        state.stations = reset ? (results || []) : state.stations.concat(results || []);
      }

      if (!state.playlist.length || state.view === "favorites") {
        state.playlist = [...state.stations];
      }

      renderStations();
      loadMore.classList.toggle(
        "hidden",
        state.view === "favorites" || !results || results.length < state.limit
      );

      $("listTitle").textContent =
        state.view === "favorites"
          ? "Избранные станции"
          : searchInput.value.trim() || countrySelect.value || genreSelect.value
          ? "Результаты поиска"
          : "Популярные станции";

      $("stationCount").textContent =
        state.view === "favorites"
          ? `Сохранено: ${state.stations.length}`
          : `Показано: ${state.stations.length}`;

      const favBtn = $("favoritesButton");
      const isFavView = state.view === "favorites";
      favBtn.textContent = isFavView ? "Все станции" : `Избранное (${favorites.size})`;
      favBtn.classList.toggle("active", isFavView);
      favBtn.setAttribute("aria-pressed", String(isFavView));
    } catch (e) {
      $("stationCount").textContent = "Ошибка загрузки";
      list.innerHTML = '<div class="empty-state">Не удалось загрузить каталог. Проверь подключение и попробуй ещё раз.</div>';
      toast("Каталог временно недоступен");
    } finally {
      state.loading = false;
      if (pendingLoad) {
        const nextReset = pendingReset;
        pendingLoad = false;
        pendingReset = false;
        loadStations(nextReset);
      }
    }
  }

  function renderStations() {
    if (!state.stations.length) {
      list.innerHTML =
        '<div class="empty-state">' +
        (state.view === "favorites"
          ? "Здесь пока нет избранных станций. Нажми на сердечко рядом с любой станцией."
          : "Ничего не найдено. Измени запрос или фильтры.") +
        "</div>";
      return;
    }

    list.innerHTML = state.stations
      .map(s => {
        const id = stationId(s);
        const isCurrent = state.current && stationId(state.current) === id;
        const active = isCurrent && (state.status === "playing" || state.status === "loading");
        const fav = favorites.has(id);
        const safeLogo = safeImageUrl(s.favicon);
        const logo = safeLogo
          ? `<img src="${esc(safeLogo)}" alt="" loading="lazy">`
          : `<svg viewBox="0 0 24 24"><path d="M4 8v8m4-12v16m4-12v8m4-12v16m4-12v8"/></svg>`;

        return `
          <article class="station-row ${active ? "is-playing" : ""}" data-id="${esc(id)}">
            <div class="station-logo">${logo}</div>
            <div class="station-copy">
              <div class="station-name">${esc(s.name || "Без названия")}</div>
              <div class="station-meta">${esc(stationMeta(s))}</div>
            </div>
            <div class="station-actions">
              <button class="station-fav" type="button" data-share="${esc(id)}" aria-label="Поделиться станцией" title="Поделиться">
                <svg viewBox="0 0 24 24"><path d="M4 12v7a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-7"/><polyline points="16 6 12 2 8 6"/><line x1="12" y1="2" x2="12" y2="15"/></svg>
              </button>
              <button class="station-fav ${fav ? "active" : ""}" type="button" data-fav="${esc(id)}" aria-label="Избранное" aria-pressed="${fav}">
                <svg viewBox="0 0 24 24"><path d="M20.8 8.8c0 4.2-8.8 10-8.8 10S3.2 13 3.2 8.8A4.4 4.4 0 0 1 12 6.5a4.4 4.4 0 0 1 8.8 2.3Z"/></svg>
              </button>
              <button class="station-play" type="button" data-play="${esc(id)}" aria-label="${active ? "Пауза" : "Воспроизвести"}">
                ${
                  active
                    ? '<svg viewBox="0 0 24 24"><path d="M6 4h4v16H6zm8 0h4v16h-4z"/></svg>'
                    : '<svg viewBox="0 0 24 24"><path d="m7 4 13 8-13 8z"/></svg>'
                }
              </button>
            </div>
          </article>`;
      })
      .join("");

    list.querySelectorAll(".station-logo img").forEach(img =>
      img.addEventListener(
        "error",
        () => {
          const row = img.closest(".station-row");
          const station = state.stations.find(s => stationId(s) === row?.dataset.id);
          img.remove();
          const logo = row?.querySelector(".station-logo");
          if (logo) logo.textContent = (station?.name || "R").trim().slice(0, 1).toUpperCase() || "R";
        },
        { once: true }
      )
    );

    list.querySelectorAll(".station-row").forEach(row =>
      row.addEventListener("click", e => {
        const shareBtn = e.target.closest("[data-share]");
        if (shareBtn) {
          e.stopPropagation();
          const station =
            state.stations.find(s => stationId(s) === shareBtn.dataset.share) ||
            state.playlist.find(s => stationId(s) === shareBtn.dataset.share);
          shareStation(station);
          return;
        }
        const favBtn = e.target.closest("[data-fav]");
        if (favBtn) {
          e.stopPropagation();
          toggleFavorite(favBtn.dataset.fav);
          return;
        }
        const station = state.stations.find(s => stationId(s) === row.dataset.id);
        if (station) playStation(station);
      })
    );
  }

  function setTrackInfo(message, isSong = false) {
    $("trackName").textContent = message;
    state.trackTitle = isSong ? message : "";
    updateMediaSession();
  }

  function stopTrackPolling() {
    if (trackPollTimer) {
      clearInterval(trackPollTimer);
      trackPollTimer = null;
    }
    trackPollStation = null;
    trackRequestId++;
  }

  async function refreshTrackInfo() {
    const station = state.current;
    const id = station?.stationuuid;
    const requestId = ++trackRequestId;
    if (state.status !== "playing" || !id) return;

    try {
      const response = await fetch(
        `${TUNEPING_API}/stations/${encodeURIComponent(id)}/now-playing`,
        { headers: { Accept: "application/json" } }
      );
      if (requestId !== trackRequestId || state.status !== "playing" || stationId(state.current) !== stationId(station)) return;

      if (response.status === 404) {
        setTrackInfo("Название песни для этой станции пока недоступно");
        return;
      }
      if (!response.ok) throw new Error("Tuneping API: " + response.status);

      const payload = await response.json();
      if (requestId !== trackRequestId || state.status !== "playing" || stationId(state.current) !== stationId(station)) return;

      const row = Array.isArray(payload?.data) ? payload.data[0] : payload?.data || payload;
      if (!row) {
        setTrackInfo("Станция пока не передаёт название песни");
        return;
      }

      const classification = String(row.classification || "").toLowerCase();
      if (classification && classification !== "song") {
        const messages = {
          ident: "Сейчас звучит идентификатор радиостанции",
          programme: "Сейчас в эфире передача",
          ad_break: "Сейчас рекламная пауза",
          empty: "Станция не передаёт название композиции",
          junk: "Нет доступной информации о песне",
          unknown: "Не удалось определить композицию"
        };
        setTrackInfo(messages[classification] || "Сейчас не музыкальная композиция");
        return;
      }

      const confirmedAt = Date.parse(row.confirmed_at || row.observed_at || "");
      if (Number.isFinite(confirmedAt) && Date.now() - confirmedAt > 10 * 60 * 1000) {
        setTrackInfo("Нет свежей информации о песне");
        return;
      }

      const artist = String(row.artist || "").trim();
      const title = String(row.title || "").trim();
      const rawTitle = String(row.raw_title || "").trim();
      const fullTrack = artist && title ? `${artist} — ${title}` : title || artist || rawTitle;

      if (fullTrack) {
        setTrackInfo(fullTrack, true);
      } else {
        setTrackInfo("Станция пока не передаёт название песни");
      }
    } catch (error) {
      if (requestId === trackRequestId) {
        setTrackInfo("Информация о песне временно недоступна");
      }
      console.warn("Не удалось получить метаданные Tuneping", error);
    }
  }

  function startTrackPolling() {
    const id = state.current?.stationuuid;
    if (state.status !== "playing") return;
    if (!id) {
      setTrackInfo("Для этой станции данные о песне недоступны");
      return;
    }
    if (trackPollTimer && trackPollStation === id) return;
    stopTrackPolling();
    trackPollStation = id;
    setTrackInfo("Получаем информацию о треке…");
    refreshTrackInfo();
    trackPollTimer = setInterval(() => {
      if (state.status === "playing") refreshTrackInfo();
      else stopTrackPolling();
    }, 60000);
  }

  function updatePlayer() {
    const mainPlay = $("mainPlay");
    const isPlaying = state.status === "playing";
    const isLoading = state.status === "loading";

    mainPlay.querySelector(".play-icon").classList.toggle("hidden", isPlaying || isLoading);
    mainPlay.querySelector(".pause-icon").classList.toggle("hidden", !isPlaying);
    mainPlay.querySelector(".button-spinner").classList.toggle("hidden", !isLoading);
    mainPlay.setAttribute("aria-label", isPlaying ? "Пауза" : "Воспроизвести");

    const nowPlaying = $("nowPlaying");
    const labels = {
      playing: "СЕЙЧАС ИГРАЕТ",
      loading: "ПОДКЛЮЧЕНИЕ...",
      paused: "НА ПАУЗЕ",
      error: "ОШИБКА ПОТОКА",
      idle: "СЕЙЧАС ИГРАЕТ"
    };
    nowPlaying.querySelector(".now-playing-label").textContent = labels[state.status] || "СЕЙЧАС ИГРАЕТ";
    nowPlaying.querySelector(".now-playing-name").textContent = state.current?.name || "Станция не выбрана";

    renderStations();
    updateMediaSession();
    syncTelegramSwipeGuards();
  }

  async function playStation(s) {
    const streamUrl = s?.url_resolved || s?.url;
    if (!s || !streamUrl) {
      toast("У станции нет доступного потока");
      return;
    }

    haptic("light");

    if (state.current && stationId(state.current) === stationId(s) && (state.status === "playing" || state.status === "loading")) {
      audio.pause();
      return;
    }

    if (state.stations.some(item => stationId(item) === stationId(s))) {
      state.playlist = [...state.stations];
    }

    state.current = s;
    state.status = "loading";
    stopTrackPolling();
    setTrackInfo("Подключаемся к радиостанции…");
    updatePlayer();

    audio.src = streamUrl;
    try {
      await audio.play();
    } catch {
      state.status = "error";
      stopTrackPolling();
      haptic("error");
      if (isInsecureHttpStream(streamUrl)) {
        setTrackInfo("Поток использует HTTP и заблокирован браузером");
        toast("Станция использует устаревший HTTP-поток");
      } else {
        setTrackInfo("Эта радиостанция не запустилась");
        toast("Не удалось запустить поток этой станции");
      }
      updatePlayer();
    }
  }

  function toggleFavorite(id) {
    haptic("light");
    if (favorites.has(id)) favorites.delete(id);
    else favorites.add(id);

    const saved = saveFavorites();
    const favBtn = $("favoritesButton");
    if (state.view !== "favorites") {
      favBtn.textContent = `Избранное (${favorites.size})`;
    }
    updatePlayer();
    if (state.view === "favorites") loadStations(true);
    toast(
      saved
        ? favorites.has(id)
          ? "Добавлено в избранное"
          : "Удалено из избранного"
        : "Не удалось сохранить избранное"
    );
  }

  audio.addEventListener("playing", () => {
    state.status = "playing";
    updatePlayer();
    startTrackPolling();
  });

  audio.addEventListener("waiting", () => {
    if (state.current && state.status === "playing") {
      state.status = "loading";
      updatePlayer();
    }
  });

  audio.addEventListener("pause", () => {
    if (state.status !== "error") {
      state.status = "paused";
      stopTrackPolling();
      setTrackInfo("Воспроизведение приостановлено");
      updatePlayer();
    }
  });

  audio.addEventListener("error", () => {
    state.status = "error";
    stopTrackPolling();
    haptic("error");
    const streamUrl = state.current?.url_resolved || state.current?.url;
    if (isInsecureHttpStream(streamUrl)) {
      setTrackInfo("HTTP-поток заблокирован политикой безопасности");
      toast("Станция недоступна (HTTP-поток)");
    } else {
      setTrackInfo("Поток радиостанции временно недоступен");
      toast("Станция временно недоступна");
    }
    updatePlayer();
  });

  $("mainPlay").addEventListener("click", () => {
    if (!state.current) {
      if (state.stations.length) {
        playStation(state.stations[0]);
      } else {
        toast("Сначала выбери станцию");
      }
      return;
    }
    haptic("light");
    if (state.status === "playing" || state.status === "loading") {
      audio.pause();
    } else {
      state.status = "loading";
      updatePlayer();
      audio.play().catch(() => {
        state.status = "error";
        updatePlayer();
        toast("Не удалось запустить эфир");
      });
    }
  });

  $("shareCurrentStation").addEventListener("click", () => {
    shareStation(state.current);
  });

  function stepStation(direction) {
    const items = state.playlist.length ? state.playlist : state.stations;
    if (!items.length) {
      toast("Список станций пуст");
      return;
    }
    const currentIdx = state.current
      ? items.findIndex(s => stationId(s) === stationId(state.current))
      : -1;

    const nextIdx =
      currentIdx === -1
        ? direction > 0 ? 0 : items.length - 1
        : (currentIdx + direction + items.length) % items.length;

    playStation(items[nextIdx]);
  }

  $("previousStation").addEventListener("click", () => stepStation(-1));
  $("nextStation").addEventListener("click", () => stepStation(1));

  [countrySelect, genreSelect].forEach(el =>
    el.addEventListener("change", () => {
      state.view = "all";
      loadStations(true);
    })
  );

  function syncClearButton() {
    clearSearchBtn.classList.toggle("hidden", !searchInput.value.trim());
  }

  searchInput.addEventListener("input", () => {
    syncClearButton();
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.view = "all";
      loadStations(true);
    }, 350);
  });

  clearSearchBtn.addEventListener("click", () => {
    searchInput.value = "";
    syncClearButton();
    state.view = "all";
    loadStations(true);
    searchInput.focus();
  });

  document.addEventListener("keydown", e => {
    const tag = document.activeElement?.tagName;
    const isTyping = tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA";
    if (!isTyping && (e.key === "/" || ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k"))) {
      e.preventDefault();
      searchInput.focus();
    }
  });

  loadMore.addEventListener("click", () => {
    state.offset += state.limit;
    loadStations(false);
  });

  $("favoritesButton").addEventListener("click", () => {
    haptic("light");
    state.view = state.view === "favorites" ? "all" : "favorites";
    if (state.view === "favorites") {
      searchInput.value = "";
      syncClearButton();
      countrySelect.value = "";
      genreSelect.value = "";
    }
    loadStations(true);
  });

  initTelegram();
  initVolume();
  setupMediaSessionHandlers();
  loadFavorites().then(async () => {
    await Promise.allSettled([loadFilters(), loadStations(true)]);
    await handleSharedStationOnLaunch();
  });
})();
