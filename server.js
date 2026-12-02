const express = require("express");
const axios = require("axios");

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

const TARGET_BASE_URL = "https://www.crunchyroll.com";
const TOKEN_ENDPOINT = "https://www.crunchyroll.com/auth/v1/token";
const COOLDOWN_MS = 10 * 60 * 1000; // 10 minutes cooldown

const SKIP_HEADERS = new Set([
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailers",
  "upgrade",
  "x-forwarded-for",
  "x-forwarded-proto",
  "x-forwarded-port",
]);

const profiles = [
  {
    id: "profile_1",
    name: "moto-g60",
    accessToken: "",
    refreshToken: "YOUR_PROFILE_1_REFRESH_TOKEN",
    cooldownUntil: 0,
    headers: {
      "user-agent": "Crunchyroll/3.129.1 Android/12 okhttp/5.3.2",
      accept: "application/json",
    },
  },
  {
    id: "profile_2",
    name: "redmi-note-9",
    accessToken: "",
    refreshToken: "YOUR_PROFILE_2_REFRESH_TOKEN",
    cooldownUntil: 0,
    headers: {
      "user-agent": "Crunchyroll/3.129.1 Android/12 okhttp/5.3.2",
      accept: "application/json",
    },
  },
];

let activeProfileIndex = 0;

function updateProfileHeaders(profile, incomingHeaders) {
  if (!profile || !incomingHeaders) return;
  for (const [key, value] of Object.entries(incomingHeaders)) {
    const lowerKey = key.toLowerCase();
    if (SKIP_HEADERS.has(lowerKey) || lowerKey === "authorization") continue;
    if (value === undefined || value === null) continue;

    const strVal = Array.isArray(value) ? value.join(", ") : String(value).trim();
    if (strVal.length > 0) {
      profile.headers[lowerKey] = strVal;
    }
  }
}

function isLimitError(statusCode, responseData) {
  if (statusCode === 429) return true;
  const raw = typeof responseData === "string" ? responseData : JSON.stringify(responseData || {});
  return raw.includes("TOO_MANY_ACTIVE_STREAMS") || raw.includes("too_many_active_streams");
}

function getNextAvailableProfile(excludeId = null) {
  const now = Date.now();
  for (let i = 0; i < profiles.length; i++) {
    const idx = (activeProfileIndex + i) % profiles.length;
    const candidate = profiles[idx];
    if (candidate.id === excludeId) continue;
    if (now >= candidate.cooldownUntil) {
      activeProfileIndex = idx;
      return candidate;
    }
  }

  const sorted = profiles
    .filter((p) => p.id !== excludeId)
    .sort((a, b) => a.cooldownUntil - b.cooldownUntil);
  if (sorted.length > 0) {
    activeProfileIndex = profiles.findIndex((p) => p.id === sorted[0].id);
    return sorted[0];
  }
  return profiles[activeProfileIndex];
}

async function refreshAccessTokenOnly(profile) {
  if (!profile || !profile.refreshToken) {
    throw new Error(`Missing refreshToken for ${profile ? profile.id : "unknown"}`);
  }

  console.log(`[REFRESH] Requesting token for ${profile.id} (${profile.name})...`);

  const formParams = new URLSearchParams();
  formParams.append("grant_type", "refresh_token");
  formParams.append("refresh_token", profile.refreshToken);
  formParams.append("scope", "offline_access");

  const refreshHeaders = {
    ...profile.headers,
    "content-type": "application/x-www-form-urlencoded",
  };

  const resp = await axios.post(TOKEN_ENDPOINT, formParams.toString(), {
    headers: refreshHeaders,
    timeout: 20000,
    validateStatus: () => true,
  });

  if (resp.status < 200 || resp.status >= 300 || !resp.data || !resp.data.access_token) {
    throw new Error(`Token refresh failed (${resp.status}): ${JSON.stringify(resp.data)}`);
  }

  // Only access_token is extracted; extra fields in JSON are ignored
  const onlyAccessToken = String(resp.data.access_token).trim();
  profile.accessToken = onlyAccessToken;
  console.log(`[REFRESH] New access_token received for ${profile.id}`);
  return onlyAccessToken;
}

function buildForwardHeaders(profile, incomingAuthHeader, overrideToken = null) {
  const headers = { ...profile.headers };

  if (overrideToken) {
    headers["authorization"] = `Bearer ${overrideToken}`;
  } else if (profile.accessToken) {
    headers["authorization"] = `Bearer ${profile.accessToken}`;
  } else if (incomingAuthHeader) {
    headers["authorization"] = String(incomingAuthHeader).trim();
  }

  return headers;
}

function buildForwardBody(req) {
  if (req.method === "GET" || req.method === "HEAD") return undefined;
  if (req.is("application/x-www-form-urlencoded") && req.body && typeof req.body === "object") {
    return new URLSearchParams(req.body).toString();
  }
  return req.body;
}

app.get("/ping", (req, res) => {
  res.status(200).json({ ok: true, activeProfile: profiles[activeProfileIndex].id });
});

app.all("*", async (req, res) => {
  let currentProfile = profiles[activeProfileIndex];
  updateProfileHeaders(currentProfile, req.headers);

  const isTokenRequest = req.path.includes("/auth/v1/token");
  const incomingAuth = req.headers["authorization"];
  const targetUrl = `${TARGET_BASE_URL}${req.originalUrl}`;
  const bodyData = buildForwardBody(req);

  try {
    let forwardHeaders = buildForwardHeaders(currentProfile, incomingAuth, null);
    if (isTokenRequest && !forwardHeaders["content-type"]) {
      forwardHeaders["content-type"] = "application/x-www-form-urlencoded";
    }

    let upstreamRes = await axios({
      method: req.method,
      url: targetUrl,
      headers: forwardHeaders,
      data: bodyData,
      timeout: 25000,
      validateStatus: () => true,
    });

    if (!isTokenRequest && isLimitError(upstreamRes.status, upstreamRes.data)) {
      console.log(
        `[LIMIT] ${currentProfile.id} hit limit (${upstreamRes.status}) on ${req.method} ${req.originalUrl}`
      );
      currentProfile.cooldownUntil = Date.now() + COOLDOWN_MS;

      const nextProfile = getNextAvailableProfile(currentProfile.id);
      console.log(`[SWITCH] ${currentProfile.id} -> ${nextProfile.id} (${nextProfile.name})`);
      updateProfileHeaders(nextProfile, req.headers);

      const freshToken = await refreshAccessTokenOnly(nextProfile);
      const retryHeaders = buildForwardHeaders(nextProfile, null, freshToken);

      console.log(`[RESEND] Retrying once with ${nextProfile.id} token: ${req.method} ${req.originalUrl}`);
      upstreamRes = await axios({
        method: req.method,
        url: targetUrl,
        headers: retryHeaders,
        data: bodyData,
        timeout: 25000,
        validateStatus: () => true,
      });
      console.log(`[RESEND] Final status after retry: ${upstreamRes.status}`);
    }

    if (isTokenRequest && upstreamRes.status >= 200 && upstreamRes.status < 300 && upstreamRes.data?.access_token) {
      currentProfile.accessToken = String(upstreamRes.data.access_token).trim();
    }

    return res.status(upstreamRes.status).send(upstreamRes.data);
  } catch (err) {
    console.error(`[ERROR] Proxy failure on ${req.originalUrl}:`, err.message);
    return res.status(502).json({
      error: "Proxy request failed",
      message: err.message || "Unknown error",
    });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Proxy running on port ${PORT}`);
});
