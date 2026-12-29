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
import { pageView, pixelEvent, type Destination, type TrackEvent } from './events';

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

let state: TrackerState = { notice: null, choice: null, unsaved: false };
let settings: EnabledSettings | null = null;
let started = false;
let landing: Attribution = {};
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
  return `${url.origin}${url.pathname}${query === '' ? '' : `?${query}`}`;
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
  const click = landing[key];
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
  if (state.choice === null || !granted(state.choice)) return;
  if (!sent.has('dataLayer')) {
    sent.add('dataLayer');
    if (entry.onceKey !== undefined) store('sessionStorage', entry.onceKey, true);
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

/** Terapkan pilihan: jalankan tag yang disetujui, hentikan yang tidak. */
function apply(choice: Choice | null): void {
  set({ choice });
  const c = choice ?? NO_CHOICE;
  for (const { destination, publicId } of settings?.tags ?? []) {
    const allowed = destination === 'GA4' ? c.analytics : c.marketing;
    if (allowed && !senders.has(destination)) {
      quiet(() => {
        if (destination !== 'GA4') senders.set(destination, startPixel(destination, publicId));
        else if (googleConsent === null) googleSend = startGoogle(publicId);
        if (destination === 'GA4' && googleSend !== null) senders.set('GA4', googleSend);
      });
    } else if (!allowed) {
      senders.delete(destination);
      frames.get(destination)?.remove();
      frames.delete(destination);
    }
  }
  quiet(() => googleConsent?.(c));
  if (!c.analytics) quiet(dropGoogleCookies);
  if (choice !== null) for (const e of pageEvents) deliver(e);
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
  if (seen.has(event.id) || pageEvents.length >= MAX_PAGE_EVENTS) return;
  seen.add(event.id);
  const entry: PageEvent = {
    event,
    sent: new Set<string>(),
    ...(onceKey === undefined ? {} : { onceKey }),
  };
  pageEvents.push(entry);
  if (started && settings !== null) deliver(entry);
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
    if (seen.has(key) || stored('sessionStorage', key) !== null) return;
    seen.add(key);
    enterPage();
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

/**
 * Simpan pilihan. Yang dikurangi berhenti seketika; yang ditambah baru berjalan sesudah server
 * menjawab bahwa catatannya tersimpan (§3.3, §3.4) [K].
 */
export async function save(wanted: Choice): Promise<SaveResult> {
  if (settings === null) return 'FAILED';
  const before = state.choice ?? NO_CHOICE;
  const kept: Choice = {
    analytics: before.analytics && wanted.analytics,
    marketing: before.marketing && wanted.marketing,
  };
  const reduces = kept.analytics !== before.analytics || kept.marketing !== before.marketing;
  const refuses = !granted(wanted);
  if (reduces) apply(kept);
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
      code?: string;
      reason?: string;
    } | null;
    const choice = parseChoice(body?.choice);
    if (res.ok && choice !== null) {
      store('localStorage', UNSENT_KEY, null);
      store('sessionStorage', LANDING_KEY, null);
      set({ unsaved: false });
      apply(choice);
      return 'SAVED';
    }
    if (res.status === 429) result = 'LIMITED';
    else if (body?.reason === 'NOTICE_OUTDATED') result = 'OUTDATED';
  } catch {
    // jaringan putus
  }
  if (result === 'OUTDATED') {
    await load();
    return result;
  }
  if (reduces || refuses) {
    // Menolak atau menarik selalu berlaku di sini, dan dicoba lagi pada kunjungan berikutnya.
    store('localStorage', UNSENT_KEY, kept);
    apply(kept);
    set({ unsaved: true });
    return 'PENDING';
  }
  return result;
}

async function load(): Promise<boolean> {
  try {
    const res = await fetch('/privasi/pengaturan', { credentials: 'same-origin' });
    if (!res.ok) return false;
    const body = (await res.json()) as EnabledSettings | { enabled: false };
    settings = body.enabled ? body : null;
    set({ notice: body.enabled ? body.notice : null });
    return true;
  } catch {
    return false;
  }
}

/** Jalankan sekali per dokumen, sesudah halaman selesai dimuat. */
export async function start(): Promise<void> {
  if (started) return;
  started = true;
  const arrived = readLanding(window.location.href, document.referrer);
  if (!(await load()) || settings === null) return;
  const current = settings as EnabledSettings;
  const unsent = current.pending ?? parseChoice(stored('localStorage', UNSENT_KEY));
  if (unsent !== null) {
    // Penarikan yang belum tercatat: tidak ada tag sampai berhasil.
    set({ unsaved: true });
    apply(NO_CHOICE);
    if ((await save(unsent)) !== 'SAVED') return;
  }
  const kept = sanitizeAttribution(stored('sessionStorage', LANDING_KEY));
  landing = arrived.touch || Object.keys(kept).length === 0 ? arrived.attribution : kept;
  if (unsent !== null) return;
  if (current.choice === null) {
    store('sessionStorage', LANDING_KEY, landing);
  } else if (granted(current.choice)) {
    if (isTouch(arrived.attribution)) {
      void send('/privasi/atribusi', { landing: arrived.attribution }).catch(() => undefined);
    }
  } else {
    store('sessionStorage', LANDING_KEY, null);
  }
  apply(current.choice);
}

export function visitPage(): void {
  quiet(enterPage);
}
