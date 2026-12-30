// src/lib/cookiePersonalization.js
export const CONSENT_COOKIE_NAME = "aicyro_cookie_consent";
export const ANON_ID_COOKIE = "aicyro_anon_id";

// How long a visitor keeps the same ID. Every visit renews it, so a visitor who
// comes back within a year always gets the same ID.
export const VISITOR_ID_DAYS = 365;
const VISITOR_ID_STORAGE_KEY = "aicyro_visitor_id";

export function setStrictCookie(name, value, days = 30) {
  if (typeof window === "undefined") return;
  const expires = new Date();
  expires.setTime(expires.getTime() + days * 24 * 60 * 60 * 1000);
  // Browsers drop a Secure cookie on plain http (other than localhost), so only
  // ask for Secure where the page itself is https.
  const secure = window.location && window.location.protocol === "https:" ? ";Secure" : "";
  document.cookie = `${name}=${encodeURIComponent(
    JSON.stringify(value),
  )};expires=${expires.toUTCString()};path=/;SameSite=Strict${secure}`;
}

export function getStrictCookie(name) {
  if (typeof window === "undefined") return null;
  const match = document.cookie.match(new RegExp("(^| )" + name + "=([^;]+)"));
  if (match) {
    try {
      return JSON.parse(decodeURIComponent(match[2]));
    } catch (e) {
      return null;
    }
  }
  return null;
}

const VALID_VISITOR_ID = /^[A-Za-z0-9_-]{6,80}$/;

/** A short visitor ID that is easy to read out and type into a search box, e.g. V-7K3P9Q2M. */
function newVisitorId() {
  const alphabet = "23456789ABCDEFGHJKMNPQRSTUVWXYZ"; // no 0/O, 1/I/L
  const bytes = new Uint8Array(8);
  if (typeof crypto !== "undefined" && crypto.getRandomValues) crypto.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  return "V-" + Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("");
}

function readStoredVisitorId() {
  try {
    const v = window.localStorage.getItem(VISITOR_ID_STORAGE_KEY);
    return v && VALID_VISITOR_ID.test(v) ? v : null;
  } catch (_) {
    return null;
  }
}

/** Saves the visitor ID in the cookie and in local storage, renewing its expiry. */
export function rememberVisitorId(id) {
  if (typeof window === "undefined" || !id || !VALID_VISITOR_ID.test(String(id))) return;
  cachedVisitorId = String(id);
  setStrictCookie(ANON_ID_COOKIE, cachedVisitorId, VISITOR_ID_DAYS);
  try {
    window.localStorage.setItem(VISITOR_ID_STORAGE_KEY, cachedVisitorId);
  } catch (_) {
    // storage blocked: the cookie still holds it
  }
}

let cachedVisitorId = null;

/**
 * The visitor's lasting ID. It stays the same on every visit from this browser:
 * it lives in a cookie and in local storage, so losing one restores it from the
 * other. Visitors who already had an ID keep it. Text chats, voice calls and the
 * cookie record are all saved under it, so searching it in Pulse finds all three.
 */
export function getOrCreateAnonId() {
  if (typeof window === "undefined") return null;
  if (cachedVisitorId) return cachedVisitorId;
  const fromCookie = getStrictCookie(ANON_ID_COOKIE);
  const existing =
    (fromCookie && VALID_VISITOR_ID.test(String(fromCookie)) ? String(fromCookie) : null) ||
    readStoredVisitorId();
  // Writing it back once per page load renews the one-year expiry.
  rememberVisitorId(existing || newVisitorId());
  return cachedVisitorId;
}
