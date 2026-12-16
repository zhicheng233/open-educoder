import { createHash, randomUUID } from "node:crypto";

import { Cookies } from "effect/unstable/http";

const EduAccessKey = "e9dd5b4322f9f7d83d009de9bfa100c3" as const;
const EduSecretKey = "2e3da06ae26ba9f76a5d8d355746f2fe" as const;

const makeEduSignature = (method: string, timestamp: string) => {
  const plaintext = `method=${method.toUpperCase()}&ak=${EduAccessKey}&sk=${EduSecretKey}&time=${timestamp}`;
  const encoded = Buffer.from(plaintext).toString("base64");

  return createHash("md5").update(encoded).digest("hex");
};

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const readCookieValue = (cookies: Cookies.Cookies, name: string) => {
  const cookieHeader = Cookies.toCookieHeader(cookies);
  const match = cookieHeader.match(RegExp(`(^| )${escapeRegExp(name)}=([^;]+)(;|$)`));

  return match?.[2] === undefined ? null : decodeURIComponent(match[2]);
};

const makePcAuthorization = (cookies: Cookies.Cookies) => {
  const authorization = readCookieValue(cookies, "_educoder_session");

  return authorization === null || authorization === "" ? "logout" : authorization;
};

export const resolveEducoderSite = (baseUrl?: string | URL): URL => {
  try {
    if (baseUrl !== undefined) {
      const url = new URL(baseUrl);
      if ((url.protocol === "http:" || url.protocol === "https:") && url.origin !== "https://data.educoder.net") {
        return new URL(url.origin);
      }
    }
  } catch {}

  return new URL("https://www.educoder.net");
};

export const makeEducoderHeaders = (method: string, cookies: Cookies.Cookies, site: URL) => {
  const timestamp = Date.now().toString();

  return {
    Accept: "application/json",
    Origin: site.origin,
    "X-EDU-Type": "pc",
    "X-EDU-Timestamp": timestamp,
    "X-EDU-Signature": makeEduSignature(method, timestamp),
    "Pc-Authorization": makePcAuthorization(cookies),
    "X-Original-Protocol": site.protocol,
    "X-Original-Host": site.host,
    "X-Original-Origin": site.origin,
    ...(site.origin !== "https://www.educoder.net" && method.toUpperCase() === "POST"
      ? { _method: "POST", "X-HTTP-Method-Override": "POST" }
      : {}),
    "X-Request-Id": randomUUID(),
  };
};
