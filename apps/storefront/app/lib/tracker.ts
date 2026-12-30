/**
 * Pelacak browser (kontrak R1a `17` §3, §4). Satu instans per dokumen; tidak berjalan di server.
 *
 * Sebelum ada persetujuan, event hanya ada di memori halaman yang sedang terbuka: tidak ada cookie,
 * `dataLayer`, atau permintaan ke platform [K]. Galat apa pun di sini tidak boleh mengganggu toko.
 */
import {
  CLICK_KEYS,
  UTM_KEYS,
  isTouch,
  readLanding,
  safeText,
  sanitizeAttribution,
  type Attribution,
} from './attribution';
import { NO_CHOICE, granted, parseChoice, type Choice } from './consent-cookie';
import { pageView, pixelEvent, type Destination, type TrackEvent, reportedPath } from './events';

export interface Notice {
  readonly title: string;
  readonly intro: string;
  readonly necessary: { readonly label: string; readonly purpose: string };
  readonly categories: readonly {
    readonly key: 'analytics' | 'marketing';
    readonly label: string;
    readonly purpose: string;
    readonly recipients: readonly string[];
  }[];
  readonly change: string;
  readonly privacyPolicyUrl: string;
}

interface EnabledSettings {
  readonly enabled: true;
  readonly policyVersion: string;
  readonly noticeHash: string;
  readonly notice: Notice;
  readonly tags: readonly { readonly destination: Destination; readonly publicId: string }[];
  readonly choice: Choice | null;
  readonly pending: Choice | null;
  readonly clicks: Attribution;
  /** Persetujuan ini berkurang di luar banner: dari `/pesanan`, perangkat lain, atau staf. */
  readonly reduced?: boolean;
}

export type SaveResult = 'SAVED' | 'OUTDATED' | 'LIMITED' | 'PENDING' | 'FAILED';

export interface TrackerState {
  readonly notice: Notice | null;
  /** `null`: belum memilih untuk versi yang berlaku. */
  readonly choice: Choice | null;
  /** Penarikan yang belum tercatat di server. */
  readonly unsaved: boolean;
}

const LANDING_KEY = 'solva_landing';
const UNSENT_KEY = 'solva_privasi_tunda';
const MAX_PAGE_EVENTS = 50;

type GtagWindow = Window & {
  dataLayer?: unknown[];
  solvaGtag?: unknown[];
} & Record<`ga-disable-${string}`, boolean>;

/**
 * `false` selama persetujuan belum dipastikan ke server: sebelum mulai, saat halaman kembali dari
 * bfcache, atau saat halaman galat tampil. Tidak ada yang dikirim.
 */
let live = false;
let state: TrackerState = { notice: null, choice: null, unsaved: false };
let settings: EnabledSettings | null = null;
let started = false;
let landing: Attribution = {};
/** Nomor urut pembacaan pilihan: hanya jawaban terbaru yang diterapkan. */
let turn = 0;
let page = { href: '', previous: '' };
interface PageEvent {
  readonly event: TrackEvent;
  readonly sent: Set<string>;
  /** Sekali per tab, diingat hanya sesudah ada persetujuan. */
  readonly onceKey?: string;
}
let pageEvents: PageEvent[] = [];
const seen = new Set<string>();
const senders = new Map<Destination, (e: TrackEvent) => void>();
const listeners = new Set<() => void>();

const quiet = (fn: () => void): void => {
  try {
    fn();
  } catch {
    // pelacakan tidak pernah mengganggu halaman
  }
};

function set(next: Partial<TrackerState>): void {
  state = { ...state, ...next };
  for (const l of listeners) l();
}

export const subscribe = (l: () => void): (() => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};
export const snapshot = (): TrackerState => state;
const SERVER_STATE = state;
export const serverSnapshot = (): TrackerState => SERVER_STATE;

function stored(area: 'sessionStorage' | 'localStorage', key: string): unknown {
  try {
    const raw = window[area].getItem(key);
    return raw === null ? null : (JSON.parse(raw) as unknown);
  } catch {
    return null;
  }
}
function store(area: 'sessionStorage' | 'localStorage', key: string, value: unknown): void {
  quiet(() => {
    if (value === null) window[area].removeItem(key);
    else window[area].setItem(key, JSON.stringify(value));
  });
}

/** Origin dan path, ditambah parameter kampanye yang aman; query lain dibuang (§4.1) [K]. */
export function cleanLocation(href: string, choice: Choice): string {
  const url = new URL(href);
  const keep = new URLSearchParams();
  for (const k of UTM_KEYS) {
    const v = safeText(url.searchParams.get(k), 150);
    if (v !== null) keep.set(k, v);
  }
  const click = sanitizeAttribution({ gclid: url.searchParams.get('gclid') }).gclid;
  if (choice.marketing && click !== undefined) keep.set('gclid', click);
  const query = keep.toString();
  return `${url.origin}${reportedPath(url.pathname)}${query === '' ? '' : `?${query}`}`;
}

/** Judul halaman pencarian memuat istilahnya, jadi diganti. */
const cleanTitle = (): string =>
  window.location.pathname.toLowerCase() === '/cari' ? 'Pencarian' : document.title;

function cleanReferrer(): string {
  if (page.previous !== '') return page.previous;
  try {
    const r = new URL(document.referrer);
    return r.origin === window.location.origin ? '' : `${r.origin}/`;
  } catch {
    return '';
  }
}

function startGoogle(id: string): (e: TrackEvent) => void {
  const w = window as unknown as GtagWindow;
  // Antrean sendiri: `window.dataLayer` milik kamus 16.3 dan tidak dibaca gtag.
  const queue = (w.solvaGtag = w.solvaGtag ?? []);
  // gtag hanya mengenali objek `arguments`, bukan array.
  function gtag(..._args: unknown[]): void {
    // eslint-disable-next-line prefer-rest-params
    queue.push(arguments);
  }
  const consent = (c: Choice): Record<string, string> => {
    const ads = c.marketing ? 'granted' : 'denied';
    return {
      analytics_storage: c.analytics ? 'granted' : 'denied',
      ad_storage: ads,
      ad_user_data: ads,
      ad_personalization: ads,
    };
  };
  const choice = state.choice ?? NO_CHOICE;
  gtag('consent', 'default', consent(choice));
  gtag('js', new Date());
  const context = (): Record<string, string> => ({
    page_location: cleanLocation(page.href, state.choice ?? NO_CHOICE),
    page_referrer: cleanReferrer(),
    page_title: cleanTitle(),
  });
  gtag('set', context());
  gtag('config', id, {
    // Per host: toko lain di domain induk yang sama tidak dapat membacanya [K].
    cookie_domain: 'none',
    send_page_view: false,
    allow_google_signals: choice.marketing,
    allow_ad_personalization_signals: choice.marketing,
  });
  googleHold = () => {
    w[`ga-disable-${id}`] = true;
  };
  googleConsent = (c) => {
    w[`ga-disable-${id}`] = !c.analytics;
    gtag('consent', 'update', consent(c));
    gtag('set', {
      allow_google_signals: c.marketing,
      allow_ad_personalization_signals: c.marketing,
    });
  };
  const s = document.createElement('script');
  s.async = true;
  s.src = `https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(id)}&l=solvaGtag`;
  document.head.appendChild(s);
  return (e) => {
    const { order_id: orderId, ...params } = e.params;
    gtag('set', context());
    gtag('event', e.name, {
      ...params,
      ...(orderId === undefined ? {} : { order_id: orderId }),
      event_id: e.id,
    });
  };
}
let googleConsent: ((c: Choice) => void) | null = null;
let googleHold: (() => void) | null = null;

const frames = new Map<Destination, HTMLIFrameElement>();

/** Pixel di bingkai terisolasi (server/tag-frame.ts). */
function startPixel(destination: 'META' | 'TIKTOK', id: string): (e: TrackEvent) => void {
  const frame = document.createElement('iframe');
  frame.setAttribute('sandbox', 'allow-scripts');
  frame.setAttribute('aria-hidden', 'true');
  frame.title = 'Tag';
  frame.tabIndex = -1;
  frame.referrerPolicy = 'no-referrer';
  frame.style.display = 'none';
  const queue: unknown[] = [{ init: destination, id }];
  let ready = false;
  const post = (m: unknown): void => frame.contentWindow?.postMessage(m, '*');
  window.addEventListener('message', (m) => {
    if (ready || m.source !== frame.contentWindow || m.source === null) return;
    if ((m.data as { solvaTag?: unknown } | null)?.solvaTag !== 'ready') return;
    ready = true;
    for (const q of queue.splice(0)) post(q);
  });
  // Click ID platform itu saja: dibaca Pixel dari alamat bingkai.
  const key = destination === 'META' ? CLICK_KEYS[1] : CLICK_KEYS[2];
  const click = landing[key] ?? settings?.clicks[key];
  frame.src = `/privasi/tag${click === undefined ? '' : `?${key}=${encodeURIComponent(click)}`}`;
  document.body.appendChild(frame);
  frames.set(destination, frame);
  return (e) => {
    const event = pixelEvent(destination, e);
    if (event === null) return;
    if (ready) post({ event });
    else queue.push({ event });
  };
}

function deliver(entry: PageEvent): void {
  const { event, sent } = entry;
  if (!live || state.choice === null || !granted(state.choice)) return;
  if (!sent.has('dataLayer')) {
    sent.add('dataLayer');
    if (entry.onceKey !== undefined) {
      seen.add(entry.onceKey);
      store('sessionStorage', entry.onceKey, true);
    }
    const w = window as unknown as GtagWindow;
    w.dataLayer = w.dataLayer ?? [];
    const { currency, value, items, ...rest } = event.params;
    w.dataLayer.push({
      event: event.name,
      event_id: event.id,
      ...rest,
      ...(items === undefined ? {} : { ecommerce: { currency, value, items } }),
    });
  }
  for (const [destination, send] of senders) {
    if (sent.has(destination)) continue;
    sent.add(destination);
    quiet(() => send(event));
  }
}

function dropGoogleCookies(): void {
  for (const part of document.cookie.split(';')) {
    const name = part.split('=')[0]?.trim() ?? '';
    if (name === '_ga' || name.startsWith('_ga_') || /^_(fbp|fbc|ttp)$/.test(name)) {
      document.cookie = `${name}=; Max-Age=0; Path=/`;
    }
  }
}

/** Hentikan tag yang tidak disetujui. Tidak pernah memulai apa pun. */
function stop(c: Choice): void {
  for (const destination of [...senders.keys()]) {
    if (destination === 'GA4' ? c.analytics : c.marketing) continue;
    senders.delete(destination);
    frames.get(destination)?.remove();
    frames.delete(destination);
  }
  quiet(() => googleConsent?.(c));
  if (!c.analytics) quiet(dropGoogleCookies);
}

/** Jalankan yang disetujui di server. Hanya untuk pilihan yang baru saja dijawab server [K]. */
function apply(choice: Choice | null): void {
  const c = choice ?? NO_CHOICE;
  live = true;
  set({ choice });
  stop(c);
  for (const { destination, publicId } of settings?.tags ?? []) {
    if (senders.has(destination) || !(destination === 'GA4' ? c.analytics : c.marketing)) continue;
    quiet(() => {
      if (destination === 'GA4') googleSend = googleSend ?? startGoogle(publicId);
      senders.set(
        destination,
        destination === 'GA4' && googleSend !== null
          ? googleSend
          : startPixel(destination as 'META' | 'TIKTOK', publicId),
      );
    });
  }
  if (choice !== null) for (const e of pageEvents) deliver(e);
}

/** Tahan semua pengiriman tanpa mengubah pilihan; cookie Google tetap, supaya sesinya tidak putus. */
export function pause(): void {
  live = false;
  quiet(() => googleHold?.());
  for (const f of frames.values()) f.remove();
  frames.clear();
  senders.clear();
}
let googleSend: ((e: TrackEvent) => void) | null = null;

function enterPage(): void {
  const href = window.location.href;
  if (page.href === href) return;
  const previous = page.href === '' ? '' : cleanLocation(page.href, NO_CHOICE);
  page = { href, previous };
  pageEvents = [];
  add(pageView());
}

function add(event: TrackEvent, onceKey?: string): void {
  if (seen.has(event.id)) return;
  seen.add(event.id);
  if (pageEvents.length >= MAX_PAGE_EVENTS) pageEvents.shift();
  const entry: PageEvent = {
    event,
    sent: new Set<string>(),
    ...(onceKey === undefined ? {} : { onceKey }),
  };
  pageEvents.push(entry);
  deliver(entry);
}

/**
 * Catat event halaman ini. Aman dipanggil sebelum pelacak siap; event disusun di dalam pelindung
 * supaya galatnya tidak menjatuhkan halaman [K].
 */
export function track(build: () => TrackEvent | null): void {
  quiet(() => {
    enterPage();
    const event = build();
    if (event !== null) add(event);
  });
}

/** Seperti `track`, sekali per tab untuk kunci yang sama. */
export function trackOnce(key: string, build: () => TrackEvent): void {
  quiet(() => {
    enterPage();
    // Ditandai hanya sesudah terkirim: persetujuan dapat datang belakangan.
    if (seen.has(key) || pageEvents.some((e) => e.onceKey === key)) return;
    if (stored('sessionStorage', key) !== null) return;
    add(build(), key);
  });
}

async function send(path: string, body: unknown): Promise<Response> {
  return fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    credentials: 'same-origin',
    keepalive: true,
  });
}

/** Sisa pilihan sesudah `wanted` diterapkan atas yang lama; tidak pernah menambah. */
const intersect = (a: Choice, b: Choice): Choice => ({
  analytics: a.analytics && b.analytics,
  marketing: a.marketing && b.marketing,
});

/**
 * Simpan pilihan (§3.3, §3.4) [K]. Yang dikurangi berhenti seketika, dan ditulis dulu ke
 * `localStorage`: tab yang ditutup selagi menyimpan tetap mencoba lagi, dan tab lain ikut berhenti
 * lewat event `storage`. Yang ditambah baru berjalan sesudah server menjawab catatannya tersimpan.
 */
export async function save(wanted: Choice): Promise<SaveResult> {
  if (settings === null) return 'FAILED';
  const before = state.choice ?? NO_CHOICE;
  const kept = intersect(before, wanted);
  const reduces = kept.analytics !== before.analytics || kept.marketing !== before.marketing;
  const keeps = reduces || !granted(wanted);
  // Jawaban pembacaan yang sedang berjalan sudah usang.
  turn += 1;
  if (keeps) {
    store('localStorage', UNSENT_KEY, kept);
    if (reduces) stop(kept);
    set({ choice: kept });
  }
  let result: SaveResult = 'FAILED';
  try {
    const res = await send('/privasi/consent', {
      categories: wanted,
      policyVersion: settings.policyVersion,
      noticeHash: settings.noticeHash,
      landing,
    });
    const body = (await res.json().catch(() => null)) as {
      choice?: unknown;
      reason?: string;
    } | null;
    const choice = parseChoice(body?.choice);
    if (res.ok && choice !== null) {
      turn += 1;
      settled();
      apply(choice);
      return 'SAVED';
    }
    if (res.status === 429) result = 'LIMITED';
    else if (body?.reason === 'NOTICE_OUTDATED') result = 'OUTDATED';
  } catch {
    // jaringan putus
  }
  if (result === 'OUTDATED') {
    // Teks atau penerimanya berubah: persetujuan lama tidak berlaku lagi untuk yang baru.
    pause();
    await refresh();
  } else if (keeps) {
    set({ unsaved: true });
    return 'PENDING';
  }
  return result;
}

function settled(): void {
  store('localStorage', UNSENT_KEY, null);
  store('sessionStorage', LANDING_KEY, null);
  set({ unsaved: false });
}

/** Kirim ulang penarikan yang belum tercatat. Server hanya mengurangi, tidak pernah menambah [K]. */
async function retry(choice: Choice, policyVersion: string, noticeHash: string): Promise<boolean> {
  try {
    const res = await send('/privasi/consent', {
      categories: choice,
      policyVersion,
      noticeHash,
      retry: true,
    });
    if (!res.ok) return false;
    settled();
    return true;
  } catch {
    return false;
  }
}

/** Dua event `storage`: tab lain berhenti, lalu membaca pilihannya lagi [K]. */
function announce(left: Choice): void {
  // Penarikan yang belum tercatat tidak boleh terhapus.
  if (stored('localStorage', UNSENT_KEY) !== null) return;
  store('localStorage', UNSENT_KEY, left);
  store('localStorage', UNSENT_KEY, null);
}

async function load(): Promise<EnabledSettings | null | 'FAILED'> {
  try {
    const res = await fetch('/privasi/pengaturan', {
      credentials: 'same-origin',
      cache: 'no-store',
    });
    if (!res.ok) return 'FAILED';
    const body = (await res.json()) as EnabledSettings | { enabled: false; reduced?: boolean };
    if (body.reduced === true) announce(body.enabled ? (body.choice ?? NO_CHOICE) : NO_CHOICE);
    return body.enabled ? body : null;
  } catch {
    return 'FAILED';
  }
}

/** Baca pilihan yang berlaku dari server, lalu terapkan. Selain itu tidak ada yang berjalan. */
async function refresh(): Promise<void> {
  const mine = (turn += 1);
  let current = await load();
  if (current !== null && current !== 'FAILED') {
    const unsent = current.pending ?? parseChoice(stored('localStorage', UNSENT_KEY));
    if (unsent !== null) {
      if (mine !== turn) return;
      settings = current;
      stop(NO_CHOICE);
      set({ notice: current.notice, choice: null, unsaved: true });
      if (!(await retry(unsent, current.policyVersion, current.noticeHash))) return;
      current = await load();
    }
  }
  // Pembacaan yang lebih baru sudah berjalan; jawabannya yang dipakai.
  if (mine !== turn || current === 'FAILED') return;
  settings = current;
  set({ notice: current?.notice ?? null });
  if (current === null) {
    set({ choice: null });
    stop(NO_CHOICE);
    return;
  }
  if (current.choice === null) store('sessionStorage', LANDING_KEY, landing);
  else if (!granted(current.choice)) store('sessionStorage', LANDING_KEY, null);
  apply(current.choice);
}

/** Jalankan sekali per dokumen, sesudah halaman selesai dimuat. */
export function start(): void {
  if (started) {
    // Kembali dari halaman galat.
    if (!live) void refresh();
    return;
  }
  started = true;
  const arrived = readLanding(window.location.href, document.referrer);
  const kept = sanitizeAttribution(stored('sessionStorage', LANDING_KEY));
  landing = arrived.touch || Object.keys(kept).length === 0 ? arrived.attribution : kept;
  // Didaftarkan sebelum tag mana pun, jadi berjalan lebih dulu daripada pendengar milik tag.
  window.addEventListener('pageshow', (e) => {
    if (!e.persisted) return;
    pause();
    void refresh();
  });
  window.addEventListener('storage', (e) => {
    if (e.key !== UNSENT_KEY) return;
    // Dari event-nya: isi `localStorage` mungkin sudah berubah lagi.
    let reduced: Choice | null = null;
    quiet(() => {
      reduced = parseChoice(JSON.parse(e.newValue ?? 'null'));
    });
    if (reduced !== null) {
      // Tab lain sedang menarik persetujuan.
      const left = intersect(state.choice ?? NO_CHOICE, reduced);
      stop(left);
      set({ choice: left });
    } else {
      void refresh();
    }
  });
  void refresh().then(() => {
    if (state.choice === null || !granted(state.choice) || !isTouch(arrived.attribution)) return;
    void send('/privasi/atribusi', { landing: arrived.attribution }).catch(() => undefined);
  });
}

export function visitPage(): void {
  quiet(enterPage);
}
