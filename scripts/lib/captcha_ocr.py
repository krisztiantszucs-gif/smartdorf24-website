#!/usr/bin/env python3
"""Read ImpressIoT login captchas.

One base64-encoded image per stdin line. Prints one JSON object per line:
{"old": "...", "beta": "..."}. The portal compares the code case-insensitively;
callers should submit only when both models agree.
"""
import base64
import json
import sys

import ddddocr


def main():
    old = ddddocr.DdddOcr(show_ad=False)
    beta = ddddocr.DdddOcr(beta=True, show_ad=False)
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        img = base64.b64decode(line)
        sys.stdout.write(json.dumps({
            "old": old.classification(img),
            "beta": beta.classification(img),
        }) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(f"captcha_ocr: {exc}", file=sys.stderr)
        sys.exit(1)
