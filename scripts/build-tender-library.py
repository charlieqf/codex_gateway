"""Build an immutable, self-contained tender library from the cumulative OCR ZIP."""
import argparse
import base64
import json
import re
import sqlite3
from contextlib import closing
from io import BytesIO
from pathlib import Path
from zipfile import ZipFile

from lxml import html
from PIL import Image


def lines(main):
    # A row already includes all text inside its cells.
    for node in main.xpath(".//tr | .//div[not(ancestor::td or ancestor::th)]"):
        if node.tag == "tr":
            yield " | ".join(" ".join(cell.itertext()).strip() for cell in node)
        elif node.get("class", "").split(" ")[0] in ("text-line", "line-grid", "cover-text"):
            yield " ".join(node.itertext()).strip()


def ingest(db, archive, item):
    path = Path(item.filename)
    doc = path.stem.removesuffix("_脱敏")
    category = path.parent.name
    if not re.fullmatch(r"(总包|搭建|设备)-[0-9]+", doc) or not doc.startswith(category + "-"):
        raise ValueError(f"Invalid document name or category: {path}")
    serial = int(doc.split("-")[1])
    root = html.fromstring(archive.read(item).decode("utf-8"))
    sections = root.xpath("//section[@data-source-page]")
    if not sections:
        raise ValueError(f"No OCR pages: {doc}")
    cover = "".join(sections[0].text_content().split())
    lot = re.search(r"BJJQ-\d{4}-\d+(?:/\d+)?", cover)
    if not lot:
        raise ValueError(f"Missing project number: {doc}")
    db.execute("INSERT INTO documents VALUES(?,?,?,?,?)", (doc, serial, category, lot[0], item.CRC))
    for p, section in enumerate(sections, 1):
        main = section.find("main")
        if main is None or section.get("id") != f"page-{p}" or section.get("data-source-page") != str(p):
            raise ValueError(f"Invalid page: {doc} #{p}")
        body = "\n".join(lines(main))
        captions = []
        for k, image in enumerate(main.iter("img"), 1):
            prefix, _, data = image.get("src", "").partition(",")
            if prefix != "data:image/jpeg;base64":
                raise ValueError(f"Invalid figure: {doc} #{p}/{k}")
            try:
                jpeg = base64.b64decode(data, validate=True)
                with Image.open(BytesIO(jpeg), formats=["JPEG"]) as original:
                    original.load()
            except (ValueError, OSError) as exc:
                raise ValueError(f"Invalid JPEG: {doc} #{p}/{k}") from exc
            db.execute("INSERT INTO images VALUES(?,?,?,?)", (doc, p, k, jpeg))
            captions.append(image.getparent().findtext("figcaption") or "")
        db.execute("INSERT INTO pages VALUES(?,?,?,?,?)",
                   (doc, p, body, json.dumps(captions, ensure_ascii=False), len(list(main.iter("table")))))


def build(source, target, previous):
    # Never overwrite a published database. CURRENT is switched separately after validation.
    target.touch(exist_ok=False)
    try:
        with closing(sqlite3.connect(target, uri=True)) as db:
            db.executescript("""
                CREATE TABLE documents(doc TEXT PRIMARY KEY, serial INTEGER UNIQUE, cat TEXT, lot TEXT, crc INTEGER);
                CREATE TABLE pages(doc TEXT,p INTEGER,body TEXT,captions TEXT,tables INTEGER,PRIMARY KEY(doc,p));
                CREATE TABLE images(doc TEXT,p INTEGER,k INTEGER,jpeg BLOB,PRIMARY KEY(doc,p,k));
            """)
            with ZipFile(source) as archive:
                for item in archive.infolist():
                    if item.filename.lower().endswith(".html"):
                        try:
                            ingest(db, archive, item)
                        except Exception as exc:
                            raise ValueError(f"{item.filename}: {exc}") from exc
            count, first, last = db.execute("SELECT count(*), min(serial), max(serial) FROM documents").fetchone()
            if first != 1 or last != count:
                raise ValueError("Expected consecutive document numbers starting at 01")
            if previous:
                db.execute("ATTACH DATABASE ? AS old", (previous.resolve(strict=True).as_uri() + "?mode=ro",))
                different = db.execute("""
                    SELECT doc FROM old.documents LEFT JOIN main.documents USING(doc)
                    WHERE main.documents.crc IS NOT old.documents.crc
                """).fetchall()
                if different:
                    raise ValueError(f"Keep previous files unchanged and assign new numbers: {different}")
            db.commit()
            pages, tables = db.execute("SELECT count(*),sum(tables) FROM pages").fetchone()
            images = db.execute("SELECT count(*) FROM images").fetchone()[0]
            print(f"{target}: documents={count} pages={pages} tables={tables} images={images}")
    except BaseException:
        target.unlink()
        raise


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--previous", type=Path, help="Most recent published library, including when rolling forward after rollback")
    args = parser.parse_args()
    build(args.archive, args.output, args.previous)
