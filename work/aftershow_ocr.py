"""Loopback server for the Aftershow local OCR engine."""
import json
import re
import sys
import threading
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from io import BytesIO
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PORT = 18746
HOST = f"127.0.0.1:{PORT}"
ORIGIN = f"http://{HOST}"
OCR_LOCK = threading.Lock()
ENGINE = None
MAX_UPLOAD = 12 * 1024 * 1024
sys.path.insert(0, str(ROOT / "work" / "ocr_runtime"))

NUMBERED = re.compile(r"^\s*(\d{1,2})\s*[.．、:：)）]\s*(.+)$")
PUNCTUATION = re.compile(r"^[\s,，.。·•|【】]+|[\s,，.。·•|【】]+$")
BETWEEN_CJK = re.compile(r"(?<=[\u3400-\u9fff])[ \t]+(?=[\u3400-\u9fff])")
DATE = re.compile(r"(20\d{2})\s*[/／.年-]\s*(\d{1,2})\s*[/／.月-]\s*(\d{1,2})")
IGNORE = re.compile(r"^(?:part\s*\d|talking|vcr|蹦迪[:：]?$|大转盘$|\(?点歌\s*\d|小红书|@|Q音|仅供|具体以|扫码)", re.I)


def clean(text):
    return PUNCTUATION.sub("", BETWEEN_CJK.sub("", text)).strip()


def detect(engine, image, offset=(0, 0)):
    import numpy as np

    result = engine(np.asarray(image)[:, :, ::-1].copy(), use_cls=False)
    if result.boxes is None:
        return []
    return [
        {"text": clean(text), "score": round(float(score), 3),
         "x": float(min(box[:, 0])) + offset[0], "y": float(min(box[:, 1])) + offset[1],
         "right": float(max(box[:, 0])) + offset[0], "bottom": float(max(box[:, 1])) + offset[1]}
        for box, text, score in zip(result.boxes, result.txts, result.scores)
    ]


def extract_poster(payload):
    from PIL import Image, ImageOps

    global ENGINE
    with Image.open(BytesIO(payload)) as source:
        if source.width * source.height > 30_000_000 or source.format not in {"JPEG", "PNG", "WEBP"}:
            raise ValueError("只支持 3000 万像素以内的 JPG、PNG 和 WebP。")
        image = ImageOps.exif_transpose(source).convert("RGB")
    if ENGINE is None:
        from rapidocr import RapidOCR
        ENGINE = RapidOCR(params={
            "EngineConfig.onnxruntime.intra_op_num_threads": 2,
            "EngineConfig.onnxruntime.inter_op_num_threads": 1,
        })
    width, height = image.size
    full = detect(ENGINE, image)
    split = round(width / 2)
    gap = round(width * .035)
    panels = [
        detect(ENGINE, image.crop((0, 0, split + gap, height))),
        detect(ENGINE, image.crop((split - gap, 0, width, height)), (split - gap, 0)),
    ]
    return interpret(full, panels, width, height)


def join_number_boxes(lines):
    merged = []
    for line in lines:
        if not re.fullmatch(r"\d{1,2}[.．、]?", line["text"]):
            merged.append(line)
            continue
        h = max(1, line["bottom"] - line["y"])
        adjacent = [entry for entry in lines if -h * .2 < entry["x"] - line["right"] < h * 3
                    and abs((entry["y"] + entry["bottom"]) - (line["y"] + line["bottom"])) < h * .85
                    and entry is not line and entry["text"]]
        if adjacent:
            title = min(adjacent, key=lambda entry: entry["x"])
            merged.append({**line, "right": title["right"], "score": min(line["score"], title["score"]),
                           "text": line["text"].rstrip(".．、") + "." + title["text"]})
    return merged


def interpret(full, panels, width, height):
    numbered = {}
    for lines in [full, *panels]:
        column_lines = sorted(join_number_boxes(lines), key=lambda line: line["y"])
        for line in column_lines:
            matched = NUMBERED.match(line["text"])
            if not matched:
                continue
            number = int(matched[1])
            if not 1 <= number <= 99:
                continue
            title = clean(matched[2])
            score = line["score"]
            # A close, unnumbered line directly under the title can be a wrapped song name.
            line_height = line["bottom"] - line["y"]
            continuations = [
                entry for entry in column_lines
                if line_height * .55 < entry["y"] - line["y"] < line_height * 1.5
                and abs(entry["x"] - line["x"]) < max(18, line_height * .85)
                and not NUMBERED.match(entry["text"]) and not IGNORE.match(entry["text"])
                and re.fullmatch(r"[\u3400-\u9fff]{2,16}", entry["text"])
            ]
            if continuations:
                title += continuations[0]["text"]
                score = min(score, continuations[0]["score"])
            side_notes = [
                entry["text"] for entry in column_lines
                if 0 <= entry["x"] - line["right"] < line_height * 2.2
                and abs(entry["y"] - line["y"]) < line_height * .5
                and re.fullmatch(r"[（(](大转盘|点歌|返场|蹦迪)[）)]", entry["text"])
            ]
            guests = [entry["text"] for entry in column_lines if re.match(r"^[（(]?with\s", entry["text"], re.I)
                      and line["y"] - line_height * .4 <= entry["y"] <= line["bottom"] + line_height * .85
                      and line["x"] <= entry["x"] <= line["right"] + line_height * 1.5]
            if guests and not re.search(r"\bwith\s", title, re.I):
                title += " " + guests[0]
            if side_notes:
                title += side_notes[0]
            previous = numbered.get(number)
            if previous is None or score > previous["score"] + .015 or (
                title.startswith(previous["title"]) and len(title) > len(previous["title"]) and score > previous["score"] - .10
            ):
                numbered[number] = {"title": title, "number": number, "score": score, "kind": "main"}
    threshold = max(5, int(max(numbered, default=0) * .57))
    if len(numbered) >= threshold:
        last = max(numbered)
        tracks = []
        for number in range(1, last + 1):
            item = numbered.get(number)
            if item is None:
                tracks.append({"title": "待补曲目 " + str(number), "number": number, "kind": "review", "note": "这个编号没有读到清晰的曲名"})
                continue
            tag = re.search(r"[（(](大转盘|点歌|返场|蹦迪)[）)]$", item["title"])
            if tag:
                item["title"] = item["title"][:tag.start()].strip()
                item["note"] = tag[1]
            guest = re.search(r"\s*[（(]?\bwith\s+(.+?)[）)]?$", item["title"], re.I)
            if guest:
                item["note"] = "嘉宾 · " + guest[1]
                item["title"] = item["title"][:guest.start()].strip()
            if item["score"] < .65:
                item["note"] = "识别置信度较低，建议对照原图"
            tracks.append(item)
        mode = "numbered"
    else:
        # A two-column poster has text clusters well away from the central gutter.
        left = [line for line in full if line["right"] < width * .61 and line["x"] < width * .34]
        right = [line for line in full if line["x"] > width * .48]
        order = [left, right] if min(len(left), len(right)) >= 4 else [full]
        section_mark = re.compile(r"^Part\s*(\d+)", re.I)
        section_starts = [line["y"] for line in full if section_mark.match(line["text"])]
        if len(section_starts) >= 2:
            start = min(section_starts) - height * .012
            tracks = sectioned(order, start, height)
            mode = "sectioned"
        else:
            tracks = [{"title": line["text"], "score": line["score"]} for group in order
                      for line in sorted(group, key=lambda line: line["y"])]
            mode = "text"
    header = [line["text"] for line in full if line["y"] < height * .21]
    date = next((DATE.search(text) for text in header if DATE.search(text)), None)
    return {"mode": mode, "items": tracks, "header": header,
            "eventDate": "-".join([date[1], date[2].zfill(2), date[3].zfill(2)]) if date else ""}


def sectioned(groups, start, height):
    items = []
    section = ""
    in_requests = False
    for group in groups:
        for line in sorted(group, key=lambda line: line["y"]):
            if line["y"] < start or line["y"] > height * .925:
                continue
            text = line["text"]
            part = re.match(r"^Part\s*(\d+)", text, re.I)
            if part:
                section = "Part " + part[1]
                in_requests = False
                continue
            if re.match(r"^Talking.*点歌", text, re.I):
                in_requests = True
                continue
            if re.search(r"N\s*选\s*1|现场观众点歌", text, re.I):
                in_requests = False
                continue
            if not text or IGNORE.match(text) or re.search(r"以实际|提供参考", text):
                continue
            names = [name for raw in re.split(r"[/／]", text) if (name := clean(raw))]
            for name in names:
                kind = "candidate" if in_requests and len(names) > 1 else "main"
                note = ""
                remark = re.search(r"[（(](大转盘|点歌|返场|蹦迪)[）)]$", name)
                if remark:
                    note = remark[1]
                    name = name[:remark.start()].strip()
                if name == "小段" or (in_requests and (len(names) == 1 or len(name) > 9)):
                    kind = "review"
                    note = "请核对这行是曲名还是演出说明"
                items.append({"title": name, "section": section, "score": line["score"], "note": note, "kind": kind})
    return items


class LocalHandler(BaseHTTPRequestHandler):
    def accepted(self):
        return self.headers.get("Host") == HOST and self.headers.get("Origin") in (None, "null", ORIGIN)

    def reply(self, status, content, content_type="application/json; charset=utf-8"):
        data = content if isinstance(content, bytes) else json.dumps(content, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        if self.headers.get("Origin") == "null":
            self.send_header("Access-Control-Allow-Origin", "null")
            self.send_header("Access-Control-Allow-Private-Network", "true")
        self.end_headers()
        self.wfile.write(data)

    def do_OPTIONS(self):
        if not self.accepted() or self.path not in ("/health", "/ocr"):
            self.reply(403, {"error": "仅供本机项目使用。"})
            return
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "null")
        self.send_header("Access-Control-Allow-Methods", "GET, POST")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, X-Aftershow")
        self.send_header("Access-Control-Allow-Private-Network", "true")
        self.end_headers()

    def do_GET(self):
        if not self.accepted():
            self.reply(403, {"error": "仅供本机项目使用。"})
        elif self.path == "/health":
            self.reply(200, {"app": "aftershow-rapidocr", "version": 1})
        elif self.path == "/":
            self.reply(200, (ROOT / "outputs" / "散场以后.html").read_bytes(), "text/html; charset=utf-8")
        else:
            self.reply(404, {"error": "页面不存在。"})
 
    def do_POST(self):
        if not self.accepted() or self.path != "/ocr" or self.headers.get("X-Aftershow") != "1":
            self.reply(403, {"error": "仅供本机项目使用。"})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = 0
        if not 0 < length <= MAX_UPLOAD:
            self.reply(413, {"error": "请选择 12 MB 以内的图片。"})
            return
        self.connection.settimeout(20)
        try:
            payload = self.rfile.read(length)
        except TimeoutError:
            self.reply(408, {"error": "读取图片超时，请重试。"})
            return
        if len(payload) != length:
            self.reply(400, {"error": "图片读取不完整，请重试。"})
            return
        if not OCR_LOCK.acquire(blocking=False):
            self.reply(429, {"error": "正在识别另一张海报，请稍后重试。"})
            return
        try:
            result = extract_poster(payload)
        except ValueError as error:
            self.reply(422, {"error": str(error)})
        except Exception as error:
            print(f"OCR error: {type(error).__name__}: {error}", file=sys.stderr, flush=True)
            self.reply(500, {"error": "本机 OCR 暂时不可用，请检查模型是否加载成功。"})
        else:
            self.reply(200, result)
        finally:
            OCR_LOCK.release()


def main():
    server = ThreadingHTTPServer(("127.0.0.1", PORT), LocalHandler)
    print(ORIGIN, flush=True)
    if "--open" in sys.argv:
        webbrowser.open(ORIGIN + "/")
    server.serve_forever()


if __name__ == "__main__":
    main()
