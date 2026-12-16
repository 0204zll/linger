import json
import os
import sys
import time

try:
    import gi
    gi.require_version("Atspi", "2.0")
    from gi.repository import Atspi
    import pyatspi
except Exception as exc:
    print(json.dumps({"ok": False, "code": "desktop_unavailable", "error": f"AT-SPI unavailable: {exc}"}))
    sys.exit(0)

Atspi.set_timeout(1200, 3000)

TARGET_PID = int(sys.argv[1]) if len(sys.argv) > 1 and sys.argv[1].isdigit() else 0
PROFILE_DIR = sys.argv[2] if len(sys.argv) > 2 else ""
BUDGET_SECS = float(sys.argv[3]) if len(sys.argv) > 3 else 20.0
IS_SERP = (sys.argv[4] == "1") if len(sys.argv) > 4 else False

DEADLINE = time.monotonic() + max(2.0, BUDGET_SECS)
NODE_CAP = 3500
DEPTH_CAP = 35

LEAF_TEXT_ROLES = ("static", "text", "label", "heading")
CONTAINER_TEXT_ROLES = ("paragraph", "list item", "table cell", "section", "article")
NON_WEB_SCHEMES = ("about:", "chrome:", "chrome-extension:", "chrome-error:", "edge:", "data:", "javascript:", "file:", "view-source:")


def pid_matches_profile(pid):
    if pid <= 0:
        return False
    if TARGET_PID > 0 and pid == TARGET_PID:
        return True
    if not PROFILE_DIR:
        return False
    try:
        with open(f"/proc/{pid}/cmdline", "rb") as f:
            raw = f.read()
        flag = f"--user-data-dir={PROFILE_DIR}".encode("utf-8", errors="ignore")
        return flag in raw
    except Exception:
        return False


def safe_role(node):
    try:
        return (node.getRoleName() or "").lower()
    except Exception:
        return ""


def safe_name(node):
    try:
        return node.name or ""
    except Exception:
        return ""


def safe_attrs(node):
    out = {}
    try:
        attrs = node.getAttributes() or []
        for entry in attrs:
            if isinstance(entry, str) and ":" in entry:
                k, v = entry.split(":", 1)
                out[k.strip().lower()] = v.strip()
    except Exception:
        pass
    return out


def safe_doc_url(node):
    try:
        doc = node.queryDocument()
        if doc is not None:
            for key in ("DocURL", "docurl", "url"):
                val = doc.getAttributeValue(key)
                if val:
                    return str(val).strip()
    except Exception:
        pass
    attrs = safe_attrs(node)
    return attrs.get("docurl") or attrs.get("doc-url") or attrs.get("url") or attrs.get("src") or ""


def safe_text(node):
    try:
        t = node.queryText()
        if t and t.characterCount > 0:
            raw = t.getText(0, min(t.characterCount, 8000))
            return raw.replace("\ufffc", " ").strip()
    except Exception:
        pass
    return ""


def safe_hyperlink_uri(node):
    try:
        hl = node.queryHyperlink()
        if hl and hl.nAnchors > 0:
            uri = hl.getURI(0)
            if uri:
                return str(uri)
    except Exception:
        pass
    attrs = safe_attrs(node)
    return attrs.get("href", "") or attrs.get("uri", "")


def normalize_omnibox_url(val):
    val = val.strip()
    if not val or " " in val:
        return ""
    lower = val.lower()
    if lower.startswith(NON_WEB_SCHEMES):
        return ""
    if "://" in val:
        return val
    authority = val.split("/", 1)[0].split("?", 1)[0].split("#", 1)[0]
    if not authority or ("." not in authority and not authority.lower().startswith("localhost")):
        return ""
    if authority.lower().startswith("localhost") or ":" in authority:
        return "http://" + val
    return "https://" + val


def is_valid_snapshot_url(url):
    if not url:
        return False
    lower = url.lower()
    return not lower.startswith(NON_WEB_SCHEMES)


def has_captcha_iframe(urls):
    for raw in urls:
        u = str(raw or "").lower()
        if (
            "challenges.cloudflare.com" in u
            or "hcaptcha.com" in u
            or "recaptcha.net" in u
            or "geo.captcha-delivery.com" in u
            or "ct.captcha-delivery.com" in u
            or "/recaptcha" in u
            or "/sorry" in u
        ):
            return True
    return False


def iter_children(node):
    try:
        count = int(node.childCount)
    except Exception:
        return
    for i in range(max(0, count)):
        if time.monotonic() >= DEADLINE:
            return
        try:
            child = node.getChildAtIndex(i)
            if child is not None:
                yield child
        except Exception:
            continue


def find_browser_app():
    try:
        desktop = pyatspi.Registry.getDesktop(0)
    except Exception:
        return None
    for app in iter_children(desktop):
        try:
            pid = int(app.get_process_id())
        except Exception:
            continue
        if pid_matches_profile(pid):
            return app
    return None


def find_document_and_address(frame):
    doc_node = None
    address_url = ""
    stack = [(frame, 0)]
    visited = 0
    while stack and visited < 500 and time.monotonic() < DEADLINE:
        node, depth = stack.pop()
        visited += 1
        role = safe_role(node)
        if role == "document web" and doc_node is None:
            doc_node = node
        elif role == "entry" and not address_url:
            candidate = normalize_omnibox_url(safe_text(node))
            if candidate:
                address_url = candidate
        if doc_node is not None and address_url:
            break
        if depth < 14 and role != "document web":
            children = list(iter_children(node))
            for child in reversed(children):
                stack.append((child, depth + 1))
    return doc_node, address_url


def extract_document(doc_node, frame_title, address_url):
    doc_url = safe_doc_url(doc_node) or address_url or ""
    doc_title = safe_name(doc_node).strip() or frame_title.strip()

    texts = []
    links = []
    iframe_urls = []
    has_password = False
    visited = 0

    def push_text(txt):
        if txt and (not texts or texts[-1] != txt):
            texts.append(txt)

    def walk(node, depth, inside_doc):
        nonlocal visited, has_password
        if visited >= NODE_CAP or depth > DEPTH_CAP or time.monotonic() >= DEADLINE:
            return False
        visited += 1
        role = safe_role(node)
        if inside_doc and role in ("document web", "internal frame"):
            f_url = safe_doc_url(node)
            if f_url:
                iframe_urls.append(f_url)
            elif role == "internal frame":
                for child in iter_children(node):
                    if safe_role(child) == "document web":
                        c_url = safe_doc_url(child)
                        if c_url:
                            iframe_urls.append(c_url)
            # Do not recurse into nested iframe documents so cross-origin/internal iframe text is never extracted.
            return False
        if role == "password text":
            try:
                if node.getState().contains(pyatspi.STATE_SHOWING):
                    has_password = True
            except Exception:
                has_password = True
        if role == "link":
            uri = safe_hyperlink_uri(node)
            label = safe_name(node).strip() or safe_text(node).strip()
            if uri and label:
                links.append({"title": label, "url": uri, "snippet": ""})

        children = list(iter_children(node))
        if role in LEAF_TEXT_ROLES and not children:
            txt = safe_text(node).strip() or safe_name(node).strip()
            if txt:
                push_text(txt)
                return True
            return False

        emitted_child_text = False
        for child in children:
            if walk(child, depth + 1, True):
                emitted_child_text = True

        if not emitted_child_text and role in (LEAF_TEXT_ROLES + CONTAINER_TEXT_ROLES + ("link",)):
            txt = safe_text(node).strip() or safe_name(node).strip()
            if txt:
                push_text(txt)
                return True
        return emitted_child_text

    walk(doc_node, 0, False)
    joined = "\n".join(texts)
    if len(joined) > 25000:
        joined = joined[:25000]
    return {
        "url": doc_url,
        "title": doc_title,
        "text": joined,
        "has_password_input": has_password,
        "iframe_urls": iframe_urls,
        "links": links,
    }


def is_busy(node):
    try:
        return node.getState().contains(pyatspi.STATE_BUSY)
    except Exception:
        return False


def main():
    best = None
    settled_since = None
    settled_mode = ""
    while time.monotonic() < DEADLINE:
        app = find_browser_app()
        if app is not None:
            for frame in iter_children(app):
                role = safe_role(frame)
                if role not in ("frame", "window"):
                    continue
                doc_node, addr = find_document_and_address(frame)
                if doc_node is None:
                    continue
                busy = is_busy(doc_node)
                snap = extract_document(doc_node, safe_name(frame), addr)
                best = snap
                valid_url = is_valid_snapshot_url(snap["url"])
                has_content = (len(snap["links"]) > 0 if IS_SERP else len(snap["text"]) >= 200)
                if not busy and valid_url and (has_content or snap["has_password_input"] or has_captcha_iframe(snap["iframe_urls"])):
                    if settled_mode != "fast":
                        settled_mode = "fast"
                        settled_since = time.monotonic()
                    elif time.monotonic() - settled_since >= 0.8:
                        print(json.dumps({"ok": True, "data": snap}))
                        return
                elif not busy and valid_url and (snap["text"] or snap["links"]):
                    if settled_mode != "slow":
                        settled_mode = "slow"
                        settled_since = time.monotonic()
                    elif time.monotonic() - settled_since >= 2.5:
                        print(json.dumps({"ok": True, "data": snap}))
                        return
                else:
                    settled_mode = ""
                    settled_since = None
                break
        time.sleep(0.25)

    if best is not None:
        print(json.dumps({"ok": True, "data": best}))
        return
    print(json.dumps({"ok": False, "error": "browser window document did not appear in AT-SPI before timeout"}))


if __name__ == "__main__":
    main()
