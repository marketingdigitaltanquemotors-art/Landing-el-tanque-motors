import { createClient, SupabaseClient } from "@supabase/supabase-js";
import {
  LeadSubmission,
  SiteSettings,
  Vehicle,
  VehicleMedia,
  defaultSettings,
  defaultVehicles,
  slugify,
} from "../site-data";

type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

type VehicleRow = {
  id: string;
  name: string;
  year: string;
  km: string;
  fuel: string;
  transmission: string;
  price: number;
  currency?: "DOP" | "USD" | null;
  features: string;
  landing_title?: string | null;
  landing_description?: string | null;
  sort_order: number;
  created_at?: string;
  updated_at?: string;
};

type MediaRow = {
  key: string;
  vehicle_id: string;
  kind: "image" | "video";
  filename: string | null;
  content_type: string | null;
  size: number | null;
  sort_order: number;
  created_at?: string;
};

type LeadRow = {
  id: string;
  vehicle: string;
  year: string;
  price: number;
  currency?: "DOP" | "USD" | null;
  down: number;
  months: number;
  monthly: number;
  date: string;
  time: string;
  name: string;
  gmail: string;
  phone: string;
  initial: string;
  timeline: string;
  created_at: string;
  appointment_status?: LeadSubmission["appointmentStatus"] | null;
  client_category?: LeadSubmission["clientCategory"] | null;
  rescheduled_date?: string | null;
  appointment_comment?: string | null;
};

export type PanelUser = {
  id: string;
  username: string;
  passwordHash: string;
  passwordSalt: string;
  role: "admin" | "seller";
  active: boolean;
  createdAt: string;
  lastLoginAt?: string;
  loginHistory?: string[];
};

type StoredMediaObject = {
  body: ReadableStream<Uint8Array>;
  contentType: string;
};

const SETTINGS_TABLE = "site_settings";
const VEHICLES_TABLE = "vehicles";
const MEDIA_TABLE = "vehicle_media";
const SUBMISSIONS_TABLE = "lead_submissions";
const DEFAULT_BUCKET = "vehicle-media";

let supabaseClient: SupabaseClient | null = null;
let defaultsReady: Promise<void> | null = null;

// Caché breve por instancia para evitar lecturas duplicadas (metadata, página
// y galería) sin mantener datos administrativos obsoletos por mucho tiempo.
const READ_CACHE_TTL_MS = 15_000;
const SIGNED_URL_CACHE_TTL_MS = 10 * 60_000;
type CacheEntry<T> = { value: T; expiresAt: number };
let settingsCache: CacheEntry<SiteSettings> | null = null;
let vehiclesCache: CacheEntry<Vehicle[]> | null = null;
const vehicleCache = new Map<string, CacheEntry<Vehicle | null>>();
const signedUrlCache = new Map<string, CacheEntry<string | null>>();

function cachedValue<T>(entry: CacheEntry<T> | undefined | null) {
  if (!entry || entry.expiresAt <= Date.now()) return undefined;
  return entry.value;
}

function cacheEntry<T>(value: T, ttl: number): CacheEntry<T> {
  return { value, expiresAt: Date.now() + ttl };
}

function invalidateVehicleCaches(id?: string) {
  vehiclesCache = null;
  if (id) vehicleCache.delete(id);
  else vehicleCache.clear();
}

function invalidateMediaCaches(key?: string, vehicleId?: string) {
  if (key) signedUrlCache.delete(key);
  invalidateVehicleCaches(vehicleId);
}

function getSupabaseConfig() {
  const url = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const bucket = process.env.SUPABASE_STORAGE_BUCKET || DEFAULT_BUCKET;

  if (!url || !serviceRoleKey) {
    throw new Error("Falta configurar Supabase en Vercel.");
  }

  return { url, serviceRoleKey, bucket };
}

function getSupabase() {
  if (!supabaseClient) {
    const { url, serviceRoleKey } = getSupabaseConfig();
    supabaseClient = createClient(url, serviceRoleKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
      },
    });
  }

  return supabaseClient;
}

function getStorageBucket() {
  return getSupabaseConfig().bucket;
}

function isMissingSupabaseConfig(error: unknown) {
  return error instanceof Error && error.message === "Falta configurar Supabase en Vercel.";
}

/**
 * Las páginas públicas no deben convertirse en un 500 por un recurso auxiliar
 * (por ejemplo, una fila de medios que fue borrada o una tabla que todavía se
 * está restaurando). Conservamos el dato que sí pudo leerse y dejamos un rastro
 * útil en los logs de Vercel para reparar la configuración sin interrumpir el
 * sitio.
 */
function logStoreReadFailure(operation: string, error: unknown) {
  console.error("[store] read failed", {
    operation,
    message: error instanceof Error ? error.message : String(error),
  });
}

async function tryEnsureDefaults() {
  try {
    await ensureDefaults();
    return true;
  } catch (error) {
    logStoreReadFailure("ensureDefaults", error);
    return false;
  }
}

function mediaUrl(key: string) {
  const encodedKey = key.split("/").map(encodeURIComponent).join("/");
  return `/api/media/${encodedKey}`;
}

function requireNoError(error: { message: string } | null) {
  if (error) throw new Error(error.message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function panelUsersFromValue(value: unknown): PanelUser[] {
  if (!isRecord(value) || !Array.isArray(value.panelUsers)) return [];
  return value.panelUsers.flatMap((item) => {
    if (!isRecord(item)) return [];
    const role = item.role === "admin" ? "admin" : item.role === "seller" ? "seller" : null;
    if (
      !role ||
      typeof item.id !== "string" ||
      typeof item.username !== "string" ||
      typeof item.passwordHash !== "string" ||
      typeof item.passwordSalt !== "string"
    ) {
      return [];
    }
    return [{
      id: item.id,
      username: item.username,
      passwordHash: item.passwordHash,
      passwordSalt: item.passwordSalt,
      role,
      active: item.active !== false,
      createdAt: typeof item.createdAt === "string" ? item.createdAt : "",
      lastLoginAt: typeof item.lastLoginAt === "string" ? item.lastLoginAt : undefined,
      loginHistory: Array.isArray(item.loginHistory)
        ? item.loginHistory.filter((value): value is string => typeof value === "string").slice(0, 10)
        : undefined,
    }];
  });
}

async function getStoredSettingsValue() {
  await ensureDefaults();
  const { data, error } = await getSupabase()
    .from(SETTINGS_TABLE)
    .select("value")
    .eq("id", "site")
    .maybeSingle<{ value: Record<string, unknown> }>();
  requireNoError(error);
  return isRecord(data?.value) ? data.value : {};
}

function currencyOverridesFromValue(value: unknown) {
  if (!isRecord(value) || !isRecord(value.vehicleCurrencies)) return {} as Record<string, "DOP" | "USD">;
  return Object.fromEntries(
    Object.entries(value.vehicleCurrencies).filter(
      ([, currency]) => currency === "DOP" || currency === "USD",
    ),
  ) as Record<string, "DOP" | "USD">;
}

async function saveVehicleCurrencyOverride(vehicleId: string, currency: "DOP" | "USD") {
  const storedValue = await getStoredSettingsValue();
  const vehicleCurrencies = currencyOverridesFromValue(storedValue);
  const { error } = await getSupabase().from(SETTINGS_TABLE).upsert({
    id: "site",
    value: {
      ...storedValue,
      vehicleCurrencies: { ...vehicleCurrencies, [vehicleId]: currency },
    } as unknown as JsonValue,
    updated_at: new Date().toISOString(),
  });
  requireNoError(error);
  settingsCache = null;
}

function toMedia(row: MediaRow): VehicleMedia {
  return {
    key: row.key,
    url: mediaUrl(row.key),
    kind: row.kind,
    filename: row.filename || "archivo",
    contentType: row.content_type || "application/octet-stream",
    size: row.size || 0,
  };
}

function toVehicle(
  row: VehicleRow,
  mediaRows: MediaRow[],
  currencyOverride?: "DOP" | "USD",
): Vehicle {
  const media = mediaRows
    .filter((item) => item.vehicle_id === row.id)
    .sort((left, right) => left.sort_order - right.sort_order)
    .map(toMedia);
  const imageMedia = media.filter((item) => item.kind === "image");
  const videoMedia = media.find((item) => item.kind === "video") || null;

  return {
    id: row.id,
    name: row.name,
    year: row.year,
    km: row.km,
    fuel: row.fuel,
    transmission: row.transmission,
    price: Number(row.price || 0),
    currency: currencyOverride || (row.currency === "USD" ? "USD" : "DOP"),
    features: row.features,
    landingTitle: row.landing_title || undefined,
    landingDescription: row.landing_description || undefined,
    images: imageMedia.map((item) => item.url),
    imageMedia,
    video: videoMedia?.url,
    videoStorageKey: videoMedia?.key,
    videoMedia,
  };
}

async function ensureDefaults() {
  if (defaultsReady) return defaultsReady;

  defaultsReady = (async () => {
    const supabase = getSupabase();
    const now = new Date().toISOString();

    const { error: settingsError } = await supabase.from(SETTINGS_TABLE).upsert(
      {
        id: "site",
        value: defaultSettings as unknown as JsonValue,
        updated_at: now,
      },
      { onConflict: "id", ignoreDuplicates: true },
    );
    requireNoError(settingsError);

    const { count, error: countError } = await supabase
      .from(VEHICLES_TABLE)
      .select("id", { count: "exact", head: true });
    requireNoError(countError);

    if (!count) {
      const vehicle = defaultVehicles[0];
      const { error: vehicleError } = await supabase.from(VEHICLES_TABLE).insert({
        id: vehicle.id,
        name: vehicle.name,
        year: vehicle.year,
        km: vehicle.km,
        fuel: vehicle.fuel,
        transmission: vehicle.transmission,
        price: vehicle.price,
        currency: vehicle.currency || "DOP",
        features: vehicle.features,
        sort_order: 0,
        created_at: now,
        updated_at: now,
      });
      requireNoError(vehicleError);
    }
  })().catch((error) => {
    defaultsReady = null;
    throw error;
  });

  return defaultsReady;
}

export async function getSettings() {
  const cached = cachedValue(settingsCache);
  if (cached) return cached;

  try {
    await tryEnsureDefaults();
    const { data, error } = await getSupabase()
      .from(SETTINGS_TABLE)
      .select("value")
      .eq("id", "site")
      .maybeSingle<{ value: SiteSettings }>();
    requireNoError(error);

    const value: Record<string, unknown> = isRecord(data?.value) ? data.value : {};
    // Never expose credential hashes through the public site settings endpoint.
    const { panelUsers: _panelUsers, vehicleCurrencies: _vehicleCurrencies, ...publicSettings } = value;
    const settings = { ...defaultSettings, ...publicSettings } as SiteSettings;
    settingsCache = cacheEntry(settings, READ_CACHE_TTL_MS);
    return settings;
  } catch (error) {
    logStoreReadFailure("getSettings", error);
    return defaultSettings;
  }
}

export async function saveSettings(settings: SiteSettings) {
  await ensureDefaults();
  const storedValue = await getStoredSettingsValue();
  const { error } = await getSupabase().from(SETTINGS_TABLE).upsert({
    id: "site",
    // Conserva los usuarios del panel, que no forman parte de los textos editables.
    value: { ...storedValue, ...defaultSettings, ...settings } as unknown as JsonValue,
    updated_at: new Date().toISOString(),
  });
  requireNoError(error);

  settingsCache = null;

  return getSettings();
}

export async function listPanelUsers() {
  try {
    return panelUsersFromValue(await getStoredSettingsValue());
  } catch (error) {
    if (isMissingSupabaseConfig(error)) return [];
    throw error;
  }
}

export async function savePanelUser(user: PanelUser) {
  const storedValue = await getStoredSettingsValue();
  const users = panelUsersFromValue(storedValue);
  if (users.some((item) => item.username.toLowerCase() === user.username.toLowerCase())) {
    throw new Error("Ese usuario ya existe.");
  }

  const { error } = await getSupabase().from(SETTINGS_TABLE).upsert({
    id: "site",
    value: { ...storedValue, panelUsers: [...users, user] } as unknown as JsonValue,
    updated_at: new Date().toISOString(),
  });
  requireNoError(error);
  settingsCache = null;
  return user;
}

export async function recordPanelUserLogin(userId: string) {
  const storedValue = await getStoredSettingsValue();
  const users = panelUsersFromValue(storedValue);
  const user = users.find((item) => item.id === userId);
  if (!user) return;

  const lastLoginAt = new Date().toISOString();
  const { error } = await getSupabase().from(SETTINGS_TABLE).upsert({
    id: "site",
    value: {
      ...storedValue,
      panelUsers: users.map((item) =>
        item.id === userId
          ? {
              ...item,
              lastLoginAt,
              loginHistory: [
                lastLoginAt,
                ...(item.loginHistory || (item.lastLoginAt ? [item.lastLoginAt] : [])),
              ].filter((value, index, values) => values.indexOf(value) === index).slice(0, 10),
            }
          : item,
      ),
    } as unknown as JsonValue,
    updated_at: lastLoginAt,
  });
  requireNoError(error);
  settingsCache = null;
}

export async function listVehicles() {
  const cached = cachedValue(vehiclesCache);
  if (cached) return cached;

  try {
    await tryEnsureDefaults();
    const supabase = getSupabase();
    let { data: vehicles, error: vehiclesError } = await supabase
      .from(VEHICLES_TABLE)
      .select("id,name,year,km,fuel,transmission,price,currency,features,landing_title,landing_description,sort_order,created_at,updated_at")
      .order("sort_order", { ascending: true })
      .order("created_at", { ascending: true });
    if (vehiclesError && /currency|column/i.test(vehiclesError.message || "")) {
      const fallback = await supabase
        .from(VEHICLES_TABLE)
        .select("id,name,year,km,fuel,transmission,price,features,landing_title,landing_description,sort_order,created_at,updated_at")
        .order("sort_order", { ascending: true })
        .order("created_at", { ascending: true });
      vehicles = fallback.data as unknown as typeof vehicles;
      vehiclesError = fallback.error;
    }
    requireNoError(vehiclesError);

    // La galería no debe impedir que se muestre el inventario. Esto también
    // permite recuperar el panel si vehicle_media fue eliminado por error.
    const { data: media, error: mediaError } = await supabase
      .from(MEDIA_TABLE)
      .select("key,vehicle_id,kind,filename,content_type,size,sort_order,created_at")
      .order("sort_order", { ascending: true })
      .order("created_at", { ascending: true });
    if (mediaError) logStoreReadFailure("listVehicles.media", mediaError);

    let currencyOverrides: Record<string, "DOP" | "USD"> = {};
    try {
      currencyOverrides = currencyOverridesFromValue(await getStoredSettingsValue());
    } catch (error) {
      logStoreReadFailure("listVehicles.currencyOverrides", error);
    }

    const result = ((vehicles || []) as VehicleRow[]).map((vehicle) =>
      toVehicle(vehicle, mediaError ? [] : (media || []) as MediaRow[], currencyOverrides[vehicle.id]),
    );
    vehiclesCache = cacheEntry(result, READ_CACHE_TTL_MS);
    return result;
  } catch (error) {
    logStoreReadFailure("listVehicles", error);
    return defaultVehicles;
  }
}

export async function getVehicleById(id: string) {
  const cached = cachedValue(vehicleCache.get(id));
  if (cached !== undefined) return cached;

  try {
    await tryEnsureDefaults();
    const supabase = getSupabase();
    let { data: vehicle, error: vehicleError } = await supabase
      .from(VEHICLES_TABLE)
      .select("id,name,year,km,fuel,transmission,price,currency,features,landing_title,landing_description,sort_order,created_at,updated_at")
      .eq("id", id)
      .maybeSingle<VehicleRow>();
    if (vehicleError && /currency|column/i.test(vehicleError.message || "")) {
      const fallback = await supabase
        .from(VEHICLES_TABLE)
        .select("id,name,year,km,fuel,transmission,price,features,landing_title,landing_description,sort_order,created_at,updated_at")
        .eq("id", id)
        .maybeSingle<VehicleRow>();
      vehicle = fallback.data as unknown as typeof vehicle;
      vehicleError = fallback.error;
    }
    requireNoError(vehicleError);

    if (!vehicle) return null;

    const { data: media, error: mediaError } = await supabase
      .from(MEDIA_TABLE)
      .select("key,vehicle_id,kind,filename,content_type,size,sort_order,created_at")
      .eq("vehicle_id", id)
      .order("sort_order", { ascending: true })
      .order("created_at", { ascending: true });
    if (mediaError) logStoreReadFailure("getVehicleById.media", mediaError);

    let currencyOverride: "DOP" | "USD" | undefined;
    try {
      currencyOverride = currencyOverridesFromValue(await getStoredSettingsValue())[id];
    } catch (error) {
      logStoreReadFailure("getVehicleById.currencyOverride", error);
    }

    const result = toVehicle(vehicle, mediaError ? [] : (media || []) as MediaRow[], currencyOverride);
    vehicleCache.set(id, cacheEntry(result, READ_CACHE_TTL_MS));
    return result;
  } catch (error) {
    logStoreReadFailure("getVehicleById", error);
    return defaultVehicles.find((item) => item.id === id) || null;
  }
}

export async function getSiteData() {
  const [settings, vehicles] = await Promise.all([getSettings(), listVehicles()]);
  return { settings, vehicles };
}

export async function upsertVehicle(input: Partial<Vehicle> & { id?: string }) {
  await ensureDefaults();
  const supabase = getSupabase();
  const now = new Date().toISOString();
  const fallbackName = input.name?.trim() || "Nuevo vehículo";
  const id = input.id?.trim() || `${slugify(fallbackName) || "vehiculo"}-${Date.now()}`;
  const current = input.id ? await getVehicleById(input.id) : null;
  const selectedCurrency: "DOP" | "USD" =
    input.currency !== undefined
      ? (input.currency === "USD" ? "USD" : "DOP")
      : (current?.currency === "USD" ? "USD" : "DOP");

  const vehicle = {
    id,
    name: fallbackName,
    year: input.year?.trim() || current?.year || "2024",
    km: input.km?.trim() || current?.km || "0 km",
    fuel: input.fuel?.trim() || current?.fuel || "Gasolina",
    transmission: input.transmission?.trim() || current?.transmission || "Automático",
    price: Math.max(0, Math.round(Number(input.price || current?.price || 0))),
    currency: selectedCurrency,
    features: input.features?.trim() || current?.features || "Motor\nPantalla\nCámara\nAsientos",
    landing_title: input.landingTitle?.trim() || current?.landingTitle || null,
    landing_description:
      input.landingDescription?.trim() || current?.landingDescription || null,
    updated_at: now,
  };

  if (current) {
    let { error } = await supabase.from(VEHICLES_TABLE).update(vehicle).eq("id", id);
    if (error && /currency|column/i.test(error.message || "")) {
      const { currency: _currency, ...legacyVehicle } = vehicle;
      error = (await supabase.from(VEHICLES_TABLE).update(legacyVehicle).eq("id", id)).error;
      if (!error) await saveVehicleCurrencyOverride(id, vehicle.currency);
    }
    requireNoError(error);
  } else {
    const { count, error: countError } = await supabase
      .from(VEHICLES_TABLE)
      .select("id", { count: "exact", head: true });
    requireNoError(countError);

    let { error } = await supabase.from(VEHICLES_TABLE).insert({
      ...vehicle,
      sort_order: Number(count || 0),
      created_at: now,
    });
    if (error && /currency|column/i.test(error.message || "")) {
      const { currency: _currency, ...legacyVehicle } = vehicle;
      error = (
        await supabase.from(VEHICLES_TABLE).insert({
          ...legacyVehicle,
          sort_order: Number(count || 0),
          created_at: now,
        })
      ).error;
      if (!error) await saveVehicleCurrencyOverride(id, vehicle.currency);
    }
    requireNoError(error);
  }

  invalidateVehicleCaches(vehicle.id);

  return getVehicleById(vehicle.id);
}

export async function deleteVehicle(id: string) {
  await ensureDefaults();
  const supabase = getSupabase();
  const bucket = getStorageBucket();
  const { data: media, error: mediaError } = await supabase
    .from(MEDIA_TABLE)
    .select("key")
    .eq("vehicle_id", id);
  requireNoError(mediaError);

  const keys = ((media || []) as Pick<MediaRow, "key">[]).map((item) => item.key);
  if (keys.length) {
    const { error } = await supabase.storage.from(bucket).remove(keys);
    requireNoError(error);
  }

  const { error } = await supabase.from(VEHICLES_TABLE).delete().eq("id", id);
  requireNoError(error);
  keys.forEach((key) => signedUrlCache.delete(key));
  invalidateVehicleCaches(id);
}

function validateMediaUpload(
  contentType: string,
  size: number,
  kind: "image" | "video",
) {
  if (kind === "image" && !contentType.startsWith("image/")) {
    throw new Error("Solo se permiten imágenes.");
  }
  if (kind === "video" && contentType !== "video/mp4") {
    throw new Error("Solo se permiten videos MP4.");
  }
  if (kind === "image" && size > 15 * 1024 * 1024) {
    throw new Error("Cada imagen debe pesar menos de 15 MB.");
  }
}

export async function createVehicleMediaUpload(
  vehicleId: string,
  input: { filename: string; contentType: string; size: number; kind: "image" | "video" },
) {
  await ensureDefaults();
  const vehicle = await getVehicleById(vehicleId);
  if (!vehicle) throw new Error("Vehículo no encontrado.");

  const contentType = input.contentType || "application/octet-stream";
  validateMediaUpload(contentType, input.size, input.kind);

  const safeName = slugify(input.filename.replace(/\.[^.]+$/, "")) || input.kind;
  const key = `vehicles/${vehicleId}/${input.kind}/${crypto.randomUUID()}-${safeName}`;
  const { data, error } = await getSupabase()
    .storage.from(getStorageBucket())
    .createSignedUploadUrl(key, { upsert: false });
  requireNoError(error);
  if (!data?.signedUrl) throw new Error("No se pudo preparar la carga del archivo.");

  return { key, uploadUrl: data.signedUrl };
}

export async function completeVehicleMediaUpload(
  vehicleId: string,
  input: { key: string; filename: string; contentType: string; size: number; kind: "image" | "video" },
) {
  await ensureDefaults();
  const vehicle = await getVehicleById(vehicleId);
  if (!vehicle) throw new Error("Vehículo no encontrado.");

  const contentType = input.contentType || "application/octet-stream";
  validateMediaUpload(contentType, input.size, input.kind);
  const allowedPrefix = `vehicles/${vehicleId}/${input.kind}/`;
  if (!input.key.startsWith(allowedPrefix)) {
    throw new Error("Archivo inválido.");
  }

  if (input.kind === "video" && vehicle.videoStorageKey) {
    await deleteMedia(vehicle.videoStorageKey);
  }

  const { data: maxSort, error: sortError } = await getSupabase()
    .from(MEDIA_TABLE)
    .select("sort_order")
    .eq("vehicle_id", vehicleId)
    .order("sort_order", { ascending: false })
    .limit(1)
    .maybeSingle<Pick<MediaRow, "sort_order">>();
  requireNoError(sortError);

  const { error: mediaError } = await getSupabase().from(MEDIA_TABLE).insert({
    key: input.key,
    vehicle_id: vehicleId,
    kind: input.kind,
    filename: input.filename,
    content_type: contentType,
    size: input.size,
    sort_order: Number(maxSort?.sort_order ?? -1) + 1,
    created_at: new Date().toISOString(),
  });
  requireNoError(mediaError);

  invalidateMediaCaches(input.key, vehicleId);

  return getVehicleById(vehicleId);
}

export async function saveVehicleMedia(vehicleId: string, file: File, kind: "image" | "video") {
  await ensureDefaults();
  const vehicle = await getVehicleById(vehicleId);
  if (!vehicle) throw new Error("Vehículo no encontrado.");

  const contentType = file.type || "application/octet-stream";
  if (kind === "image" && !contentType.startsWith("image/")) {
    throw new Error("Solo se permiten imágenes.");
  }
  if (kind === "video" && contentType !== "video/mp4") {
    throw new Error("Solo se permiten videos MP4.");
  }
  if (kind === "image" && file.size > 15 * 1024 * 1024) {
    throw new Error("Cada imagen debe pesar menos de 15 MB.");
  }

  if (kind === "video" && vehicle.videoStorageKey) {
    await deleteMedia(vehicle.videoStorageKey);
  }

  const safeName = slugify(file.name.replace(/\.[^.]+$/, "")) || kind;
  const key = `vehicles/${vehicleId}/${kind}/${crypto.randomUUID()}-${safeName}`;
  const supabase = getSupabase();
  const bucket = getStorageBucket();
  const body = await file.arrayBuffer();
  const { error: uploadError } = await supabase.storage.from(bucket).upload(key, body, {
    contentType,
    cacheControl: "31536000",
    upsert: false,
  });
  requireNoError(uploadError);

  const { data: maxSort, error: sortError } = await supabase
    .from(MEDIA_TABLE)
    .select("sort_order")
    .eq("vehicle_id", vehicleId)
    .order("sort_order", { ascending: false })
    .limit(1)
    .maybeSingle<Pick<MediaRow, "sort_order">>();
  requireNoError(sortError);

  const { error: mediaError } = await supabase.from(MEDIA_TABLE).insert({
    key,
    vehicle_id: vehicleId,
    kind,
    filename: file.name,
    content_type: contentType,
    size: file.size,
    sort_order: Number(maxSort?.sort_order ?? -1) + 1,
    created_at: new Date().toISOString(),
  });
  requireNoError(mediaError);

  invalidateMediaCaches(key, vehicleId);

  return getVehicleById(vehicleId);
}

export async function deleteMedia(key: string) {
  await ensureDefaults();
  const supabase = getSupabase();
  const bucket = getStorageBucket();
  const { error: storageError } = await supabase.storage.from(bucket).remove([key]);
  requireNoError(storageError);

  const { error: mediaError } = await supabase.from(MEDIA_TABLE).delete().eq("key", key);
  requireNoError(mediaError);
  invalidateMediaCaches(key);
}

export async function getMediaSignedUrl(key: string): Promise<string | null> {
  const cached = cachedValue(signedUrlCache.get(key));
  if (cached !== undefined) return cached;

  await ensureDefaults();

  const supabase = getSupabase();

  const { data: allowed, error: mediaError } = await supabase
    .from(MEDIA_TABLE)
    .select("key")
    .eq("key", key)
    .maybeSingle<Pick<MediaRow, "key">>();

  requireNoError(mediaError);

  if (!allowed) {
    signedUrlCache.set(key, cacheEntry(null, READ_CACHE_TTL_MS));
    return null;
  }

  const { data, error } = await supabase
    .storage
    .from(getStorageBucket())
    .createSignedUrl(key, 86400);

  requireNoError(error);

  const signedUrl = data?.signedUrl ?? null;
  signedUrlCache.set(key, cacheEntry(signedUrl, SIGNED_URL_CACHE_TTL_MS));
  return signedUrl;
}

export async function addSubmission(
  input: Omit<LeadSubmission, "id" | "createdAt" | "appointmentStatus" | "clientCategory" | "rescheduledDate" | "appointmentComment"> & {
    appointmentStatus?: LeadSubmission["appointmentStatus"];
    clientCategory?: LeadSubmission["clientCategory"];
    rescheduledDate?: string;
    appointmentComment?: string;
  },
) {
  await ensureDefaults();
  const required = [input.vehicle, input.date, input.time, input.name, input.phone, input.timeline];
  if (required.some((value) => !String(value || "").trim())) {
    throw new Error("Faltan datos obligatorios.");
  }

  const submission: LeadSubmission = {
    ...input,
    id: `lead-${crypto.randomUUID()}`,
    vehicle: input.vehicle.trim(),
    year: input.year.trim(),
    price: Math.max(0, Math.round(Number(input.price || 0))),
    currency: input.currency === "USD" ? "USD" : "DOP",
    down: Math.max(0, Math.round(Number(input.down || 0))),
    months: Math.max(0, Math.round(Number(input.months || 0))),
    monthly: Math.max(0, Math.round(Number(input.monthly || 0))),
    name: input.name.trim(),
    gmail: input.gmail.trim(),
    phone: input.phone.trim(),
    initial: input.initial.trim(),
    timeline: input.timeline.trim(),
    createdAt: new Date().toISOString(),
    appointmentStatus: "pending",
    clientCategory: "active",
    appointmentComment: String(input.appointmentComment || "").trim(),
  };

  const { error } = await getSupabase().from(SUBMISSIONS_TABLE).insert({
    id: submission.id,
    vehicle: submission.vehicle,
    year: submission.year,
    price: submission.price,
    currency: submission.currency,
    down: submission.down,
    months: submission.months,
    monthly: submission.monthly,
    date: submission.date,
    time: submission.time,
    name: submission.name,
    gmail: submission.gmail,
    phone: submission.phone,
    initial: submission.initial,
    timeline: submission.timeline,
    appointment_status: submission.appointmentStatus,
    client_category: submission.clientCategory,
    rescheduled_date: submission.rescheduledDate || null,
    appointment_comment: submission.appointmentComment,
    created_at: submission.createdAt,
  });
  requireNoError(error);

  return submission;
}

export async function listSubmissions() {
  try {
    await tryEnsureDefaults();
    const supabase = getSupabase();
    const result = await supabase
      .from(SUBMISSIONS_TABLE)
      .select("id,vehicle,year,price,currency,down,months,monthly,date,time,name,gmail,phone,initial,timeline,appointment_status,client_category,rescheduled_date,appointment_comment,created_at")
      .order("created_at", { ascending: false });
    let data = result.data as LeadRow[] | null;
    let error = result.error;

    // Permite que el panel siga mostrando las citas mientras se aplica la migración
    // de client_category en instalaciones existentes de Supabase.
    if (error && /client_category|currency|column/i.test(error.message || "")) {
      const fallback = await supabase
        .from(SUBMISSIONS_TABLE)
        .select("id,vehicle,year,price,down,months,monthly,date,time,name,gmail,phone,initial,timeline,appointment_status,rescheduled_date,appointment_comment,created_at")
        .order("created_at", { ascending: false });
      data = fallback.data as LeadRow[] | null;
      error = fallback.error;
    }
    requireNoError(error);

    return ((data || []) as LeadRow[]).map((row) => ({
      id: row.id,
      vehicle: row.vehicle,
      year: row.year,
      price: Number(row.price || 0),
      currency: row.currency === "USD" ? "USD" : "DOP",
      down: Number(row.down || 0),
      months: Number(row.months || 0),
      monthly: Number(row.monthly || 0),
      date: row.date,
      time: row.time,
      name: row.name,
      gmail: row.gmail,
      phone: row.phone,
      initial: row.initial,
      timeline: row.timeline,
      createdAt: row.created_at,
      appointmentStatus: row.appointment_status || "pending",
      clientCategory:
        row.client_category ||
        (row.appointment_status === "deleted" ||
        row.appointment_status === "purchased" ||
        row.appointment_status === "not_qualified"
          ? row.appointment_status
          : "active"),
      rescheduledDate: row.rescheduled_date || undefined,
      appointmentComment: row.appointment_comment || "",
    }));
  } catch (error) {
    logStoreReadFailure("listSubmissions", error);
    return [];
  }
}

export async function deleteSubmission(id: string) {
  const submissionId = id.trim();
  if (!submissionId) throw new Error("Falta la cita a eliminar.");

  await ensureDefaults();
  const { error } = await getSupabase()
    .from(SUBMISSIONS_TABLE)
    .delete()
    .eq("id", submissionId);
  requireNoError(error);
}

export async function updateSubmissionStatus(
  id: string,
  appointmentStatus: LeadSubmission["appointmentStatus"],
  rescheduledDate?: string,
  appointmentComment = "",
  clientCategory: LeadSubmission["clientCategory"] = "active",
  canReschedule = true,
) {
  const submissionId = id.trim();
  if (!submissionId) throw new Error("Falta la cita a actualizar.");
  if (!["pending", "attended", "no_show", "rescheduled"].includes(appointmentStatus)) {
    throw new Error("Estado de cita inválido.");
  }
  const normalizedDate = String(rescheduledDate || "").trim();
  const normalizedComment = String(appointmentComment || "").trim();
  if (!canReschedule && appointmentStatus === "rescheduled") {
    throw new Error("Solo un administrador puede reagendar una cita.");
  }
  if (!["active", "deleted", "purchased", "not_qualified", "unidentified", "in_process_banking", "banking_cancelled"].includes(clientCategory)) {
    throw new Error("Categoría de cliente inválida.");
  }
  if (canReschedule && appointmentStatus === "rescheduled" && !normalizedDate) {
    throw new Error("Selecciona la nueva fecha de la cita.");
  }

  await ensureDefaults();
  const baseUpdate = {
    appointment_status: appointmentStatus,
    appointment_comment: normalizedComment,
    ...(canReschedule
      ? { rescheduled_date: appointmentStatus === "rescheduled" ? normalizedDate : null }
      : {}),
  };
  const supabase = getSupabase();
  const result = await supabase
    .from(SUBMISSIONS_TABLE)
    .update({ ...baseUpdate, client_category: clientCategory })
    .eq("id", submissionId);
  if (result.error && /client_category|column/i.test(result.error.message || "")) {
    const fallback = await supabase
      .from(SUBMISSIONS_TABLE)
      .update(baseUpdate)
      .eq("id", submissionId);
    requireNoError(fallback.error);
    return;
  }
  requireNoError(result.error);
}
