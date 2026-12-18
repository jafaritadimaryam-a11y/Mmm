"""Backend proxy for the Iranian market dashboard.

Run behind HTTPS on a host that is permitted and able to reach TSETMC and Codal.
"""
from datetime import datetime, timezone
from urllib.parse import quote, urljoin
import os
import httpx
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware

app = FastAPI(title="Iran Market Dashboard API", version="1.1.0")

# Set CORS_ORIGINS to the exact public frontend origin(s), comma-separated.
# Example: https://my-dashboard.example.com
origins = [x.strip() for x in os.getenv("CORS_ORIGINS", "*").split(",") if x.strip()]
app.add_middleware(
    CORSMiddleware,
    allow_origins=origins,
    allow_credentials=False,
    allow_methods=["GET"],
    allow_headers=["Accept", "Content-Type"],
)

SYMBOLS = {"فولاد", "فخوز", "هرمز", "کاوه", "فجهان"}
TSE = "https://cdn.tsetmc.com/api"
CODAL = "https://search.codal.ir/api/search"
HEADERS = {
    "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120 Safari/537.36",
    "Accept": "application/json, text/plain, */*",
}

def now_iso():
    return datetime.now(timezone.utc).isoformat()

async def get_json(client: httpx.AsyncClient, url: str, params=None):
    response = await client.get(url, params=params, headers=HEADERS)
    response.raise_for_status()
    try:
        return response.json()
    except ValueError as exc:
        raise ValueError("منبع داده پاسخ JSON معتبر نداد.") from exc

def pick_closing_info(payload):
    if not isinstance(payload, dict):
        return {}
    item = payload.get("closingPriceInfo", payload)
    if isinstance(item, list):
        return item[0] if item else {}
    return item if isinstance(item, dict) else {}

@app.get("/")
async def root():
    return {"service": "iran-market-dashboard", "docs": "/docs", "health": "/api/health"}

@app.get("/api/health")
async def health():
    # This checks the application process only, not the upstream data providers.
    return {"ok": True, "service": "iran-market-dashboard", "time": now_iso()}

@app.get("/api/company/{symbol}")
async def company(symbol: str):
    if symbol not in SYMBOLS:
        raise HTTPException(status_code=404, detail="نماد در فهرست پشتیبانی‌شده نیست.")

    price = None
    filings = []
    warnings = []
    timeout = httpx.Timeout(18.0, connect=8.0)
    async with httpx.AsyncClient(follow_redirects=True, timeout=timeout) as client:
        # TSETMC: resolve the exact symbol before requesting its closing-price data.
        try:
            search = await get_json(
                client, f"{TSE}/Instrument/GetInstrumentSearch/{quote(symbol, safe='')}"
            )
            rows = search.get("instrumentSearch", []) if isinstance(search, dict) else []
            if not isinstance(rows, list):
                rows = []
            match = next(
                (row for row in rows
                 if isinstance(row, dict) and row.get("lVal18AFC") == symbol),
                None,
            )
            if match and match.get("insCode"):
                quote_payload = await get_json(
                    client, f"{TSE}/ClosingPrice/GetClosingPriceInfo/{quote(str(match['insCode']), safe='')}"
                )
                item = pick_closing_info(quote_payload)
                last = item.get("pDrCotVal", item.get("pl"))
                previous = item.get("priceYesterday", item.get("py"))
                volume = item.get("qTotTran5J", item.get("qTotTran5J"))
                try:
                    change = (
                        (float(last) - float(previous)) / float(previous) * 100
                        if last is not None and previous not in (None, 0, "0")
                        else None
                    )
                except (TypeError, ValueError, ZeroDivisionError):
                    change = None
                if last is not None:
                    price = {
                        "last_price": last,
                        "volume": volume,
                        "change_percent": change,
                        "currency": "ریال",
                        "as_of": now_iso(),
                    }
                else:
                    warnings.append("پاسخ TSETMC دریافت شد، اما فیلد قیمت در ساختار پاسخ پیدا نشد.")
            else:
                warnings.append("نماد دقیق در پاسخ جست‌وجوی TSETMC پیدا نشد.")
        except (httpx.HTTPError, ValueError, KeyError, TypeError) as exc:
            warnings.append(f"دریافت قیمت از TSETMC ناموفق بود: {str(exc)[:160]}")

        # Codal: return links to filings; financial statements are not parsed into KPIs.
        try:
            params = {
                "Symbol": symbol,
                "PageNumber": 1,
                "Length": 12,
                "Category": 1,
                "CompanyState": -1,
                "search": "true",
            }
            result = await get_json(client, f"{CODAL}/v2/q", params=params)
            letters = result.get("Letters", []) if isinstance(result, dict) else []
            if not isinstance(letters, list):
                letters = []
            for letter in letters[:12]:
                if not isinstance(letter, dict):
                    continue
                raw_url = letter.get("Url") or ""
                if not raw_url:
                    continue
                filing_url = urljoin("https://www.codal.ir", raw_url)
                if not filing_url.startswith("https://www.codal.ir/"):
                    continue
                filings.append({
                    "title": str(letter.get("Title") or "اطلاعیه")[:300],
                    "date": letter.get("PublishDateTime") or letter.get("SentDateTime"),
                    "url": filing_url,
                    "kind": "صورت مالی / اطلاعیه",
                })
        except (httpx.HTTPError, ValueError, KeyError, TypeError) as exc:
            warnings.append(f"دریافت اطلاعیه‌های کدال ناموفق بود: {str(exc)[:160]}")

    return {
        "symbol": symbol,
        "price": price,
        "filings": filings,
        "sources": {
            "market": "TSETMC" if price else "TSETMC (unavailable)",
            "filings": "Codal" if filings else "Codal (unavailable)",
        },
        "warnings": warnings,
        "retrieved_at": now_iso(),
    }
