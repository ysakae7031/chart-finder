"""
東証プライム市場の全銘柄について、直近約1年分の日足株価を取得し、
画面（site/index.html）が読み込む site/data/prices.json を作るスクリプト。

GitHub Actions から毎日自動で実行されます（.github/workflows/update.yml）。
手元で試す場合:  pip install yfinance pandas xlrd  →  python scripts/fetch_prices.py
"""

from __future__ import annotations

import io
import json
import math
import os
import sys
import time
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pandas as pd

ROOT = Path(__file__).resolve().parent.parent
OUT_DIR = ROOT / "site" / "data"
PRICES_PATH = OUT_DIR / "prices.json"
TICKERS_PATH = OUT_DIR / "tickers.json"

# JPX が毎月公開している「東証上場銘柄一覧」。
# ファイル名が変わることがあるため、まず掲載ページからリンクを探し、見つからなければ既知の場所を順に試す
JPX_PAGE_URL = "https://www.jpx.co.jp/markets/statistics-equities/misc/01.html"
JPX_FALLBACK_URLS = [
    "https://www.jpx.co.jp/markets/statistics-equities/misc/tvdivq0000001vg2-att/data_j.xlsx",
    "https://www.jpx.co.jp/markets/statistics-equities/misc/tvdivq0000001vg2-att/data_j.xls",
]
PRIME_LABEL = "プライム（内国株式）"

PERIOD = "1y"          # 取得期間
BATCH_SIZE = 80        # 1回にまとめて取得する銘柄数
THREADS = 4            # 同時に取りに行く数（多すぎると Yahoo! 側に制限されやすい）
BATCH_PAUSE = 2.0      # 取得の合間に空ける秒数（相手サーバーへの配慮）
MIN_DAYS = 20          # これより日数の少ない銘柄（上場直後など）は除外
MIN_SUCCESS_RATE = 0.7 # 取得できた割合がこれ未満なら、今日の更新を中止して前日のデータを残す

JST = timezone(timedelta(hours=9))
USER_AGENT = "Mozilla/5.0 (chart-pattern-finder; personal use)"


def log(msg: str) -> None:
    print(msg, flush=True)


def http_get(url: str, timeout: int = 60) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=timeout) as res:
        return res.read()


# ---------------------------------------------------------------- 銘柄一覧

def normalize_code(value) -> str | None:
    """JPX一覧のコード列を '7203' や '130A' の形にそろえる。"""
    if value is None or (isinstance(value, float) and math.isnan(value)):
        return None
    if isinstance(value, float) and value.is_integer():
        value = int(value)
    code = str(value).strip().upper()
    if code.endswith(".0"):
        code = code[:-2]
    return code or None


def ensure_excel_reader(is_xlsx: bool) -> str:
    """Excel を読む部品が入っていなければ、その場で入れる（自動実行の設定を変えずに済むように）。"""
    module, package = ("openpyxl", "openpyxl") if is_xlsx else ("xlrd", "xlrd")
    try:
        __import__(module)
    except ImportError:
        import subprocess
        log(f"  {package} を追加で入れます…")
        subprocess.check_call([sys.executable, "-m", "pip", "install", "-q", package])
    return module


def parse_jpx_list(xls_bytes: bytes) -> list[dict]:
    is_xlsx = xls_bytes[:2] == b"PK"  # .xlsx は中身が zip 形式
    engine = ensure_excel_reader(is_xlsx)
    df = pd.read_excel(io.BytesIO(xls_bytes), dtype=object, engine=engine)
    df.columns = [str(c).strip() for c in df.columns]
    need = ["コード", "銘柄名", "市場・商品区分", "33業種区分"]
    missing = [c for c in need if c not in df.columns]
    if missing:
        raise ValueError(f"JPX一覧の列が想定と違います: 不足 {missing} / 実際 {list(df.columns)}")
    prime = df[df["市場・商品区分"].astype(str).str.strip() == PRIME_LABEL]
    rows = []
    for _, r in prime.iterrows():
        code = normalize_code(r["コード"])
        if not code:
            continue
        sector = str(r["33業種区分"]).strip()
        rows.append({
            "c": code,
            "n": str(r["銘柄名"]).strip(),
            "s": "" if sector in ("-", "nan") else sector,
        })
    if len(rows) < 500:
        raise ValueError(f"プライム銘柄が {len(rows)} 件しか見つかりません。一覧の形式が変わった可能性があります")
    return rows


def load_previous_json(name: str):
    """前回 GitHub Pages に公開したファイルを取り直す（失敗時の予備）。"""
    base = os.environ.get("PAGES_URL", "").rstrip("/")
    if not base:
        return None
    try:
        return json.loads(http_get(f"{base}/data/{name}", timeout=30))
    except Exception as e:  # noqa: BLE001
        log(f"  前回の {name} も取得できませんでした: {e}")
        return None


def find_list_urls() -> list[str]:
    """掲載ページにある data_j.xls(x) へのリンクを探し、既知の場所と合わせて試す順に返す。"""
    import re
    from urllib.parse import urljoin

    urls: list[str] = []
    try:
        html = http_get(JPX_PAGE_URL, timeout=30).decode("utf-8", errors="ignore")
        for href in re.findall(r'href="([^"]*data_j\.xlsx?)"', html):
            full = urljoin(JPX_PAGE_URL, href)
            if full not in urls:
                urls.append(full)
    except Exception as e:  # noqa: BLE001
        log(f"  JPXの掲載ページを読めませんでした: {e}")
    for u in JPX_FALLBACK_URLS:
        if u not in urls:
            urls.append(u)
    return urls


def get_prime_list() -> list[dict]:
    log("東証の銘柄一覧を取得しています…")
    for url in find_list_urls():
        try:
            rows = parse_jpx_list(http_get(url))
            log(f"  プライム市場: {len(rows)} 銘柄（{url.rsplit('/', 1)[-1]}）")
            return rows
        except Exception as e:  # noqa: BLE001
            log(f"  {url} は使えませんでした: {e}")
    prev = load_previous_json("tickers.json")
    if isinstance(prev, list) and prev:
        log(f"  前回の一覧（{len(prev)} 銘柄）を使います")
        return prev
    raise SystemExit("銘柄一覧が取得できないため中止します")


# ---------------------------------------------------------------- 株価取得

def split_download(df: pd.DataFrame, tickers: list[str]) -> dict[str, pd.DataFrame]:
    """yf.download の結果を銘柄ごとの表に分ける。
    yfinance のバージョンによって列の並び（銘柄が上段か項目が上段か）が違うため両方に対応。"""
    out: dict[str, pd.DataFrame] = {}
    if df is None or df.empty:
        return out
    cols = df.columns
    if isinstance(cols, pd.MultiIndex):
        lv0 = set(map(str, cols.get_level_values(0)))
        ticker_level = 0 if any(t in lv0 for t in tickers) else 1
        for t in tickers:
            try:
                sub = df.xs(t, axis=1, level=ticker_level)
            except KeyError:
                continue
            if "Close" in sub.columns:
                out[t] = sub
    elif len(tickers) == 1 and "Close" in cols:
        out[tickers[0]] = df
    return out


def download_batch(tickers: list[str]) -> dict[str, pd.DataFrame]:
    import yfinance as yf

    df = yf.download(
        tickers=tickers,
        period=PERIOD,
        interval="1d",
        group_by="ticker",
        auto_adjust=True,  # 株式分割などを考慮した株価
        threads=THREADS,
        progress=False,
        timeout=30,
    )
    result = {}
    for t, sub in split_download(df, tickers).items():
        sub = sub[["Close", "Volume"]].copy()
        sub = sub[pd.notna(sub["Close"])]
        if len(sub) >= MIN_DAYS:
            result[t] = sub
    return result


def safe_batch(batch: list[str], label: str) -> dict[str, pd.DataFrame]:
    """1回分を取得。1銘柄も取れなかったとき（一時的な制限など）は少し待って1度だけやり直す。"""
    for attempt in (1, 2):
        try:
            got = download_batch(batch)
        except Exception as e:  # noqa: BLE001
            log(f"  {label} でエラー: {e}")
            got = {}
        if got or attempt == 2:
            return got
        log(f"  {label} は1銘柄も取得できなかったので、30秒待ってやり直します")
        time.sleep(30)
    return {}


def fetch_all(codes: list[str]) -> dict[str, pd.DataFrame]:
    tickers = [f"{c}.T" for c in codes]
    got: dict[str, pd.DataFrame] = {}
    batches = [tickers[i:i + BATCH_SIZE] for i in range(0, len(tickers), BATCH_SIZE)]
    for i, batch in enumerate(batches, 1):
        got.update(safe_batch(batch, f"{i}回目"))
        log(f"  {i}/{len(batches)} 回目完了（累計 {len(got)} 銘柄）")
        time.sleep(BATCH_PAUSE)

    missing = [t for t in tickers if t not in got]
    if missing and len(missing) < len(tickers):
        log(f"取得できなかった {len(missing)} 銘柄を少し待ってから再取得します…")
        time.sleep(20)
        for j in range(0, len(missing), 20):
            try:
                got.update(download_batch(missing[j:j + 20]))
            except Exception as e:  # noqa: BLE001
                log(f"  再取得でエラー: {e}")
            time.sleep(BATCH_PAUSE)
    return {t[:-2]: df for t, df in got.items()}


# ---------------------------------------------------------------- 出力

def to_date_str(idx) -> str:
    ts = pd.Timestamp(idx)
    if ts.tzinfo is not None:
        ts = ts.tz_convert("Asia/Tokyo")
    return ts.strftime("%Y-%m-%d")


def round_price(x: float) -> float:
    return round(float(x), 1) if abs(x) >= 100 else round(float(x), 2)


def build_payload(stock_list: list[dict], prices: dict[str, pd.DataFrame]) -> dict:
    per_stock: dict[str, dict[str, tuple[float, int]]] = {}
    all_dates: set[str] = set()
    for code, df in prices.items():
        rows = {}
        for idx, r in df.iterrows():
            close = r["Close"]
            if close is None or pd.isna(close) or close <= 0:
                continue
            vol = r["Volume"]
            vol = 0 if vol is None or pd.isna(vol) else int(vol)
            d = to_date_str(idx)
            rows[d] = (round_price(close), vol)
            all_dates.add(d)
        if len(rows) >= MIN_DAYS:
            per_stock[code] = rows

    dates = sorted(all_dates)
    stocks = []
    for meta in stock_list:
        rows = per_stock.get(meta["c"])
        if not rows:
            continue
        stocks.append({
            **meta,
            "p": [rows[d][0] if d in rows else None for d in dates],
            "v": [rows[d][1] if d in rows else None for d in dates],
        })
    return {
        "updated": datetime.now(JST).strftime("%Y-%m-%dT%H:%M:%S+09:00"),
        "lastDate": dates[-1] if dates else None,
        "market": "東証プライム",
        "dates": dates,
        "stocks": stocks,
    }


def write_json(path: Path, obj) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(obj, ensure_ascii=False, separators=(",", ":"), allow_nan=False),
                    encoding="utf-8")


def main() -> int:
    stock_list = get_prime_list()
    write_json(TICKERS_PATH, stock_list)

    log(f"株価を取得しています（{len(stock_list)} 銘柄・期間 {PERIOD}）…")
    prices = fetch_all([s["c"] for s in stock_list])
    rate = len(prices) / max(1, len(stock_list))
    log(f"取得できた銘柄: {len(prices)} / {len(stock_list)}（{rate:.0%}）")

    if rate < MIN_SUCCESS_RATE:
        log("取得できた割合が少なすぎるため、今日の更新は中止します（公開中の前回データはそのまま残ります）")
        return 1

    payload = build_payload(stock_list, prices)
    write_json(PRICES_PATH, payload)
    size_mb = PRICES_PATH.stat().st_size / 1_000_000
    log(f"保存しました: {PRICES_PATH.relative_to(ROOT)}（{len(payload['stocks'])} 銘柄、"
        f"{len(payload['dates'])} 営業日、最新 {payload['lastDate']}、{size_mb:.1f}MB）")
    return 0


if __name__ == "__main__":
    sys.exit(main())
