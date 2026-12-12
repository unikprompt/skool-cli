import { describe, it, expect } from "vitest";
import { classifyPageResponse, looksBlocked, sessionInfoFromAuthState } from "../src/core/page-fetch.js";

const page = (json: string) =>
  `<html><head></head><body><script id="__NEXT_DATA__" type="application/json">${json}</script></body></html>`;

describe("classifyPageResponse", () => {
  it("extracts the payload from a normal page", () => {
    const r = classifyPageResponse({ status: 200, html: page('{"page":"/x","props":{}}'), finalUrl: "https://www.skool.com/g" });
    expect(r).toEqual({ ok: true, data: { page: "/x", props: {} }, finalUrl: "https://www.skool.com/g" });
  });

  it("classifies firewall challenges as blocked", () => {
    expect(classifyPageResponse({ status: 202, html: "", finalUrl: "u", wafAction: "challenge" })).toMatchObject({ ok: false, kind: "blocked" });
    expect(classifyPageResponse({ status: 405, html: "", finalUrl: "u" })).toMatchObject({ ok: false, kind: "blocked" });
    expect(classifyPageResponse({ status: 429, html: "", finalUrl: "u" })).toMatchObject({ ok: false, kind: "blocked" });
    expect(looksBlocked({ status: 200, html: "<script src='https://x.awswaf.com/challenge.js'></script>", finalUrl: "u" })).toBe(true);
  });

  it("classifies other statuses as http errors", () => {
    expect(classifyPageResponse({ status: 500, html: "boom", finalUrl: "u" })).toMatchObject({ ok: false, kind: "http_error", status: 500 });
    expect(classifyPageResponse({ status: 404, html: "", finalUrl: "u" })).toMatchObject({ ok: false, kind: "http_error", status: 404 });
  });

  it("reports a page without payload, or with a broken one", () => {
    expect(classifyPageResponse({ status: 200, html: "<html>Mantenimiento</html>", finalUrl: "u" })).toMatchObject({ ok: false, kind: "no_next_data" });
    expect(classifyPageResponse({ status: 200, html: page("{not json"), finalUrl: "u" })).toMatchObject({ ok: false, kind: "no_next_data" });
  });
});

describe("sessionInfoFromAuthState", () => {
  const jwt = (payload: object) =>
    `${Buffer.from('{"alg":"none"}').toString("base64url")}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.firma-falsa`;

  it("reports no session when there is no auth cookie", () => {
    expect(sessionInfoFromAuthState({ cookies: [] })).toEqual({ hasAuthCookie: false, expiresAt: null });
    expect(sessionInfoFromAuthState(null)).toEqual({ hasAuthCookie: false, expiresAt: null });
    expect(sessionInfoFromAuthState({ cookies: [{ name: "auth_token", domain: ".otro.com", value: "x" }] }).hasAuthCookie).toBe(false);
  });

  it("takes the earliest of cookie expiry and token expiry", () => {
    const info = sessionInfoFromAuthState({
      cookies: [{ name: "auth_token", domain: ".skool.com", expires: 1800000000, value: jwt({ exp: 1790000000 }) }],
    });
    expect(info.hasAuthCookie).toBe(true);
    expect(info.expiresAt?.getTime()).toBe(1790000000 * 1000);
  });

  it("handles session cookies and opaque tokens", () => {
    const info = sessionInfoFromAuthState({
      cookies: [{ name: "auth_token", domain: "www.skool.com", expires: -1, value: "token-opaco-de-prueba" }],
    });
    expect(info).toEqual({ hasAuthCookie: true, expiresAt: null });
  });

  it("never returns the token itself", () => {
    const token = jwt({ exp: 1790000000, user_id: "abc" });
    const info = sessionInfoFromAuthState({ cookies: [{ name: "auth_token", domain: ".skool.com", expires: 1800000000, value: token }] });
    expect(JSON.stringify(info)).not.toContain(token);
    expect(JSON.stringify(info)).not.toContain("firma-falsa");
  });
});
