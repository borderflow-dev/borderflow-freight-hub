
import { createClient } from "npm:@supabase/supabase-js@2";

/* ==========================================
   BORDERFLOW PROFESSIONAL FLEET GPS
   Supabase Edge Function: fleet-gps
   ========================================== */

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;
const SUPABASE_SERVICE_ROLE_KEY =
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

if (!SUPABASE_URL || !SUPABASE_ANON_KEY || !SUPABASE_SERVICE_ROLE_KEY) {
  throw new Error("Missing Supabase environment configuration.");
}

const admin = createClient(
  SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY,
  {
    auth: {
      persistSession: false,
      autoRefreshToken: false
    }
  }
);

const authClient = createClient(
  SUPABASE_URL,
  SUPABASE_ANON_KEY,
  {
    auth: {
      persistSession: false,
      autoRefreshToken: false
    }
  }
);

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json"
};

class ApiError extends Error {
  constructor(
    public status: number,
    message: string
  ) {
    super(message);
  }
}

function response(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: CORS_HEADERS
  });
}

function fail(status: number, message: string): never {
  throw new ApiError(status, message);
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) {
    fail(400, `${name} is required.`);
  }

  return (value as string).trim();
}

function optionalNumber(value: unknown, name: string): number | null {
  if (value === undefined || value === null || value === "") {
    return null;
  }

  const result = Number(value);

  if (!Number.isFinite(result)) {
    fail(400, `${name} must be a valid number.`);
  }

  return result;
}

async function hashToken(token: string): Promise<string> {
  const bytes = new TextEncoder().encode(token);
  const digest = await crypto.subtle.digest("SHA-256", bytes);

  return Array.from(new Uint8Array(digest))
    .map(byte => byte.toString(16).padStart(2, "0"))
    .join("");
}

function generateToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));

  return Array.from(bytes)
    .map(byte => byte.toString(16).padStart(2, "0"))
    .join("");
}

/* ==========================================
   AUTHENTICATION
   ========================================== */

async function getAuthenticatedUser(req: Request) {
  const header = req.headers.get("Authorization");

  if (!header?.startsWith("Bearer ")) {
    fail(401, "Authentication required.");
  }

  const jwt = header.slice(7);

  const { data, error } = await authClient.auth.getUser(jwt);

  if (error || !data.user) {
    fail(401, "Invalid or expired login session.");
  }

  return data.user;
}

async function verifyCompanyMembership(
  userId: string,
  companyId: string
) {
  const { data, error } = await admin
    .from("company_members")
    .select("id, role")
    .eq("company_id", companyId)
    .eq("user_id", userId)
    .maybeSingle();

  if (error) {
    console.error("Membership lookup:", error);
    fail(500, "Could not verify company membership.");
  }

  if (!data) {
    fail(403, "You are not authorised for this company.");
  }

  return data;
}

/* ==========================================
   VEHICLE REGISTRATION
   ========================================== */

async function addVehicle(
  companyId: string,
  body: Record<string, unknown>
) {
  const registration = requiredString(
    body.registration,
    "Vehicle registration"
  ).toUpperCase();

  const vehicleType =
    typeof body.vehicle_type === "string"
      ? body.vehicle_type.trim()
      : "Truck";

  const makeModel =
    typeof body.make_model === "string"
      ? body.make_model.trim()
      : null;

  const { data, error } = await admin
    .from("bf_fleet_vehicles")
    .insert({
      id: crypto.randomUUID(),
      company_id: companyId,
      registration,
      vehicle_type: vehicleType,
      make_model: makeModel,
      active: true,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    })
    .select(
      "id, company_id, registration, vehicle_type, make_model, active, created_at"
    )
    .single();

  if (error) {
    console.error("Vehicle registration:", error);

    if (error.code === "23505") {
      fail(409, "This vehicle registration already exists.");
    }

    fail(500, "Vehicle registration failed.");
  }

  return {
    success: true,
    vehicle: data
  };
}

/* ==========================================
   LIST COMPANY VEHICLES
   ========================================== */

async function listVehicles(companyId: string) {
  const { data, error } = await admin
    .from("bf_fleet_vehicles")
    .select(
      "id, company_id, registration, vehicle_type, make_model, active, created_at, updated_at"
    )
    .eq("company_id", companyId)
    .order("created_at", { ascending: false });

  if (error) {
    console.error("Vehicle listing:", error);
    fail(500, "Could not retrieve company vehicles.");
  }

  return {
    success: true,
    vehicles: data || []
  };
}

/* ==========================================
   CREATE DRIVER TRACKING SESSION
   ========================================== */

async function createTrackingSession(
  companyId: string,
  body: Record<string, unknown>
) {
  const vehicleId = requiredString(body.vehicle_id, "Vehicle ID");

  const { data: vehicle, error: vehicleError } = await admin
    .from("bf_fleet_vehicles")
    .select("id, registration, company_id, active")
    .eq("id", vehicleId)
    .eq("company_id", companyId)
    .maybeSingle();

  if (vehicleError || !vehicle) {
    fail(404, "Company vehicle not found.");
  }

  if (!vehicle.active) {
    fail(400, "This vehicle is inactive.");
  }

  let shipmentId: string | null = null;

  if (body.shipment_id) {
    shipmentId = requiredString(body.shipment_id, "Shipment ID");

    const { data: shipment, error } = await admin
      .from("shipments")
      .select("id")
      .eq("id", shipmentId)
      .eq("company_id", companyId)
      .maybeSingle();

    if (error || !shipment) {
      fail(404, "Shipment not found in this company.");
    }
  }

  const hours = Number(body.expires_in_hours ?? 24);

  if (!Number.isFinite(hours) || hours < 1 || hours > 168) {
    fail(400, "Tracking expiry must be between 1 and 168 hours.");
  }

  const token = generateToken();
  const tokenHash = await hashToken(token);

  const expiresAt = new Date(
    Date.now() + hours * 60 * 60 * 1000
  ).toISOString();

  const { data, error } = await admin
    .from("bf_tracking_sessions")
    .insert({
      id: crypto.randomUUID(),
      company_id: companyId,
      vehicle_id: vehicleId,
      shipment_id: shipmentId,
      token_hash: tokenHash,
      driver_name:
        typeof body.driver_name === "string"
          ? body.driver_name.trim()
          : null,
      driver_consent_at: null,
      expires_at: expiresAt,
      revoked_at: null,
      created_at: new Date().toISOString()
    })
    .select("id, vehicle_id, shipment_id, expires_at")
    .single();

  if (error) {
    console.error("Session creation:", error);
    fail(500, "Could not create tracking session.");
  }

  return {
    success: true,
    session: data,
    tracking_token: token,
    vehicle_registration: vehicle.registration,
    expires_at: expiresAt
  };
}

/* ==========================================
   DRIVER SESSION VALIDATION
   ========================================== */

async function getDriverSession(token: unknown) {
  const rawToken = requiredString(token, "Tracking token");
  const tokenHash = await hashToken(rawToken);

  const { data, error } = await admin
    .from("bf_tracking_sessions")
    .select("*")
    .eq("token_hash", tokenHash)
    .maybeSingle();

  if (error || !data) {
    fail(401, "Invalid tracking session.");
  }

  if (data.revoked_at) {
    fail(403, "This tracking session has been stopped.");
  }

  if (new Date(data.expires_at).getTime() <= Date.now()) {
    fail(403, "This tracking session has expired.");
  }

  return data;
}

/* ==========================================
   DRIVER START TRACKING WITH CONSENT
   ========================================== */

async function startDriverTracking(
  body: Record<string, unknown>
) {
  const session = await getDriverSession(body.tracking_token);

  if (body.consent !== true) {
    fail(403, "Driver consent is required before GPS tracking.");
  }

  const update: Record<string, unknown> = {
    driver_consent_at: new Date().toISOString()
  };

  if (typeof body.driver_name === "string" && body.driver_name.trim()) {
    update.driver_name = body.driver_name.trim();
  }

  const { error } = await admin
    .from("bf_tracking_sessions")
    .update(update)
    .eq("id", session.id)
    .is("revoked_at", null);

  if (error) {
    console.error("Driver consent:", error);
    fail(500, "Could not activate driver tracking.");
  }

  return {
    success: true,
    message: "Driver consent recorded. GPS updates are now permitted."
  };
}

/* ==========================================
   DRIVER STOP TRACKING
   ========================================== */

async function stopDriverTracking(
  body: Record<string, unknown>
) {
  const session = await getDriverSession(body.tracking_token);

  const { error } = await admin
    .from("bf_tracking_sessions")
    .update({
      revoked_at: new Date().toISOString()
    })
    .eq("id", session.id)
    .is("revoked_at", null);

  if (error) {
    console.error("Driver stop tracking:", error);
    fail(500, "Could not stop GPS sharing.");
  }

  return {
    success: true,
    message: "GPS sharing has been stopped."
  };
}

/* ==========================================
   SAVE REAL DRIVER GPS LOCATION
   ========================================== */

async function updateLocation(
  body: Record<string, unknown>
) {
  const session = await getDriverSession(body.tracking_token);

  if (!session.driver_consent_at) {
    fail(403, "Driver must first provide tracking consent.");
  }

  const latitude = optionalNumber(body.latitude, "Latitude");
  const longitude = optionalNumber(body.longitude, "Longitude");

  if (latitude === null || longitude === null) {
    fail(400, "Latitude and longitude are required.");
  }

  if (latitude < -90 || latitude > 90) {
    fail(400, "Latitude is outside the valid range.");
  }

  if (longitude < -180 || longitude > 180) {
    fail(400, "Longitude is outside the valid range.");
  }

  const accuracy = optionalNumber(body.accuracy_m, "Accuracy");
  const speed = optionalNumber(body.speed_kmh, "Speed");
  const heading = optionalNumber(body.heading, "Heading");

  if (accuracy !== null && (accuracy < 0 || accuracy > 100000)) {
    fail(400, "GPS accuracy is invalid.");
  }

  if (speed !== null && (speed < 0 || speed > 300)) {
    fail(400, "GPS speed is invalid.");
  }

  if (heading !== null && (heading < 0 || heading > 360)) {
    fail(400, "GPS heading is invalid.");
  }

  const { data: currentSession, error: sessionError } = await admin
    .from("bf_tracking_sessions")
    .select("id, driver_consent_at, revoked_at, expires_at")
    .eq("id", session.id)
    .maybeSingle();

  if (
    sessionError ||
    !currentSession ||
    !currentSession.driver_consent_at ||
    currentSession.revoked_at ||
    new Date(currentSession.expires_at).getTime() <= Date.now()
  ) {
    fail(403, "Tracking session is no longer active.");
  }

  const recordedAt = new Date().toISOString();

  const { data, error } = await admin
    .from("bf_gps_locations")
    .insert({
      id: crypto.randomUUID(),
      company_id: session.company_id,
      session_id: session.id,
      latitude,
      longitude,
      accuracy_m: accuracy,
      speed_kmh: speed,
      heading,
      recorded_at: recordedAt,
      created_at: recordedAt
    })
    .select("id, latitude, longitude, recorded_at")
    .single();

  if (error) {
    console.error("GPS location save:", error);
    fail(500, "Could not save GPS location.");
  }

  return {
    success: true,
    location: data
  };
}

/* ==========================================
   GET LIVE COMPANY TRUCK LOCATIONS
   ========================================== */

async function getLiveLocations(companyId: string) {
  const now = new Date().toISOString();

  const { data: sessions, error: sessionError } = await admin
    .from("bf_tracking_sessions")
    .select(
      "id, company_id, vehicle_id, shipment_id, driver_name, expires_at, driver_consent_at"
    )
    .eq("company_id", companyId)
    .is("revoked_at", null)
    .not("driver_consent_at", "is", null)
    .gt("expires_at", now);

  if (sessionError) {
    console.error("Live sessions:", sessionError);
    fail(500, "Could not retrieve tracking sessions.");
  }

  if (!sessions?.length) {
    return {
      success: true,
      locations: [],
      connected: 0
    };
  }

  const sessionIds = sessions.map(item => item.id);
  const vehicleIds = [...new Set(sessions.map(item => item.vehicle_id))];

  const { data: vehicles, error: vehicleError } = await admin
    .from("bf_fleet_vehicles")
    .select("id, registration, vehicle_type, make_model, active")
    .eq("company_id", companyId)
    .in("id", vehicleIds);

  if (vehicleError) {
    fail(500, "Could not retrieve vehicle details.");
  }

  const { data: gpsRecords, error: gpsError } = await admin
    .from("bf_gps_locations")
    .select(
      "id, session_id, latitude, longitude, accuracy_m, speed_kmh, heading, recorded_at"
    )
    .eq("company_id", companyId)
    .in("session_id", sessionIds)
    .order("recorded_at", { ascending: false })
    .limit(2000);

  if (gpsError) {
    console.error("GPS records:", gpsError);
    fail(500, "Could not retrieve GPS locations.");
  }

  const vehicleMap = new Map(
    (vehicles || []).map(vehicle => [vehicle.id, vehicle])
  );

  const latestBySession = new Map<string, Record<string, unknown>>();

  for (const gps of gpsRecords || []) {
    if (!latestBySession.has(gps.session_id)) {
      latestBySession.set(gps.session_id, gps);
    }
  }

  const locations = sessions.map(session => {
    const gps = latestBySession.get(session.id);
    const vehicle = vehicleMap.get(session.vehicle_id);

    const ageSeconds = gps
      ? Math.max(
          0,
          Math.floor(
            (Date.now() - new Date(gps.recorded_at).getTime()) / 1000
          )
        )
      : null;

    return {
      session_id: session.id,
      vehicle_id: session.vehicle_id,
      shipment_id: session.shipment_id,
      registration: vehicle?.registration ?? "Unknown",
      vehicle_type: vehicle?.vehicle_type ?? null,
      make_model: vehicle?.make_model ?? null,
      driver_name: session.driver_name,
      latitude: gps?.latitude ?? null,
      longitude: gps?.longitude ?? null,
      accuracy_m: gps?.accuracy_m ?? null,
      speed_kmh: gps?.speed_kmh ?? null,
      heading: gps?.heading ?? null,
      recorded_at: gps?.recorded_at ?? null,
      age_seconds: ageSeconds,
      gps_status:
        ageSeconds === null
          ? "awaiting_first_location"
          : ageSeconds <= 120
            ? "live"
            : ageSeconds <= 600
              ? "delayed"
              : "stale"
    };
  });

  return {
    success: true,
    connected: locations.filter(
      item => item.gps_status === "live"
    ).length,
    locations
  };
}

/* ==========================================
   COMPANY REVOKE TRACKING SESSION
   ========================================== */

async function revokeTrackingSession(
  companyId: string,
  sessionId: string
) {
  const { data: session, error: lookupError } = await admin
    .from("bf_tracking_sessions")
    .select("id")
    .eq("id", sessionId)
    .eq("company_id", companyId)
    .maybeSingle();

  if (lookupError || !session) {
    fail(404, "Tracking session not found.");
  }

  const { error } = await admin
    .from("bf_tracking_sessions")
    .update({
      revoked_at: new Date().toISOString()
    })
    .eq("id", sessionId)
    .eq("company_id", companyId)
    .is("revoked_at", null);

  if (error) {
    fail(500, "Could not stop tracking session.");
  }

  return {
    success: true,
    message: "Tracking session revoked."
  };
}

/* ==========================================
   MAIN REQUEST HANDLER
   ========================================== */

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: CORS_HEADERS });
  }

  if (req.method !== "POST") {
    return response({ error: "Method not allowed." }, 405);
  }

  try {
    const body = await req.json();

    if (!body || typeof body !== "object" || Array.isArray(body)) {
      fail(400, "Invalid request body.");
    }

    const action = requiredString(body.action, "Action");

    // Driver endpoints use their dedicated tracking token.
    if (action === "start_tracking") {
      return response(await startDriverTracking(body));
    }

    if (action === "update_location") {
      return response(await updateLocation(body));
    }

    if (action === "stop_tracking") {
      return response(await stopDriverTracking(body));
    }

    // Remaining operations require a signed-in company member.
    const user = await getAuthenticatedUser(req);
    const companyId = requiredString(body.company_id, "Company ID");

    await verifyCompanyMembership(user.id, companyId);

    switch (action) {
      case "add_vehicle":
        return response(await addVehicle(companyId, body));

      case "list_vehicles":
        return response(await listVehicles(companyId));

      case "create_tracking_session":
        return response(
          await createTrackingSession(companyId, body)
        );

      case "get_live_locations":
        return response(await getLiveLocations(companyId));

      case "revoke_tracking_session":
        return response(
          await revokeTrackingSession(
            companyId,
            requiredString(body.session_id, "Session ID")
          )
        );

      default:
        fail(400, `Unsupported action: ${action}`);
    }
  } catch (error) {
    console.error("BorderFlow fleet-gps error:", error);

    if (error instanceof ApiError) {
      return response({ error: error.message }, error.status);
    }

    return response(
      { error: "An unexpected fleet tracking error occurred." },
      500
    );
  }
});
