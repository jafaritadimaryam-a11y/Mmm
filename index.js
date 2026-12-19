const SYMBOLS = new Set(["فولاد", "فخوز", "هرمز", "کاوه", "فجهان"]);

const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, OPTIONS",
  "access-control-allow-headers": "Content-Type, Accept",
  "cache-control": "no-store",
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: JSON_HEADERS,
  });
}

function nowIso() {
  return new Date().toISOString();
}

async function getJson(url, label) {
  const response = await fetch(url, {
    method: "GET",
    headers: {
      "Accept": "application/json, text/plain, */*",
    },
    signal: AbortSignal.timeout(15000),
  });

  if (!response.ok) {
    throw new Error(`${label}: HTTP ${response.status}`);
  }

  return await response.json();
}

function pickClosingInfo(payload) {
  if (!payload || typeof payload !== "object") return {};
  const item = payload.closingPriceInfo ?? payload;
  if (Array.isArray(item)) return item[0] ?? {};
  return item && typeof item === "object" ? item : {};
}

export default {
  async fetch(request) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: JSON_HEADERS });
    }

    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method !== "GET") {
      return json({ detail: "Method Not Allowed" }, 405);
    }

    if (path === "/") {
      return json({
        service: "iran-market-dashboard",
        runtime: "cloudflare-workers",
        health: "/api/health",
        company_example: "/api/company/%D9%81%D9%88%D9%84%D8%A7%D8%AF",
      });
    }

    if (path === "/api/health") {
      return json({
        ok: true,
        service: "iran-market-dashboard",
        runtime: "cloudflare-workers",
        time: nowIso(),
      });
    }

    if (path.startsWith("/api/company/")) {
      let symbol;
      try {
        symbol = decodeURIComponent(path.slice("/api/company/".length));
      } catch {
        return json({ detail: "Invalid symbol encoding" }, 400);
      }

      if (!SYMBOLS.has(symbol)) {
        return json({ detail: "نماد در فهرست پشتیبانی‌شده نیست." }, 404);
      }

      let price = null;
      const filings = [];
      const warnings = [];

      // TSETMC: first find the instrument code, then fetch its closing price.
      try {
        const searchUrl =
          "https://cdn.tsetmc.com/api/Instrument/GetInstrumentSearch/" +
          encodeURIComponent(symbol);

        const search = await getJson(searchUrl, "TSETMC instrument search");
        const rows = Array.isArray(search?.instrumentSearch)
          ? search.instrumentSearch
          : [];

        const match = rows.find(
          (row) => row && row.lVal18AFC === symbol
        );

        if (match?.insCode) {
          const quoteUrl =
            "https://cdn.tsetmc.com/api/ClosingPrice/GetClosingPriceInfo/" +
            encodeURIComponent(String(match.insCode));

          const quotePayload = await getJson(quoteUrl, "TSETMC closing price");
          const item = pickClosingInfo(quotePayload);
          const last = item.pDrCotVal ?? item.pl ?? null;
          const previous = item.priceYesterday ?? item.py ?? null;
          const volume = item.qTotTran5J ?? null;

          let change = null;
          if (last !== null && previous !== null && Number(previous) !== 0) {
            const nLast = Number(last);
            const nPrevious = Number(previous);
            if (Number.isFinite(nLast) && Number.isFinite(nPrevious)) {
              change = ((nLast - nPrevious) / nPrevious) * 100;
            }
          }

          if (last !== null) {
            price = {
              last_price: last,
              volume,
              change_percent: change,
              currency: "ریال",
              as_of: nowIso(),
            };
          } else {
            warnings.push("پاسخ TSETMC دریافت شد، اما فیلد قیمت پیدا نشد.");
          }
        } else {
          warnings.push("نماد دقیق در پاسخ جست‌وجوی TSETMC پیدا نشد.");
        }
      } catch (error) {
        console.error("TSETMC request failed", {
          symbol,
          message: String(error?.message ?? error),
        });
        warnings.push(`دریافت قیمت از TSETMC ناموفق بود: ${String(error?.message ?? error).slice(0, 180)}`);
      }

      // Codal: return announcement links; this does not calculate financial KPIs.
      try {
        const params = new URLSearchParams({
          Symbol: symbol,
          PageNumber: "1",
          Length: "12",
          Category: "1",
          CompanyState: "-1",
          search: "true",
        });

        const result = await getJson(
          `https://search.codal.ir/api/search/v2/q?${params.toString()}`,
          "Codal search"
        );

        const letters = Array.isArray(result?.Letters) ? result.Letters : [];
        for (const letter of letters.slice(0, 12)) {
          if (!letter || typeof letter !== "object") continue;
          const rawUrl = letter.Url ?? "";
          if (!rawUrl) continue;

          const filingUrl = new URL(rawUrl, "https://www.codal.ir").toString();
          if (!filingUrl.startsWith("https://www.codal.ir/")) continue;

          filings.push({
            title: String(letter.Title ?? "اطلاعیه").slice(0, 300),
            date: letter.PublishDateTime ?? letter.SentDateTime ?? null,
            url: filingUrl,
            kind: "صورت مالی / اطلاعیه",
          });
        }
      } catch (error) {
        console.error("Codal request failed", {
          symbol,
          message: String(error?.message ?? error),
        });
        warnings.push(`دریافت اطلاعیه‌های کدال ناموفق بود: ${String(error?.message ?? error).slice(0, 180)}`);
      }

      return json({
        symbol,
        price,
        filings,
        sources: {
          market: price ? "TSETMC" : "TSETMC (unavailable)",
          filings: filings.length ? "Codal" : "Codal (unavailable)",
        },
        warnings,
        retrieved_at: nowIso(),
      });
    }

    return json({ detail: "Not Found" }, 404);
  },
};
