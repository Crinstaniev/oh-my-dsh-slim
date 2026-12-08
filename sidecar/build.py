"""Build byte-reproducible standalone and plugin-owned Python zipapps."""
import argparse
import io
from pathlib import Path
from zipfile import ZipFile, ZipInfo


def build():
    here = Path(__file__).resolve().parent
    out = io.BytesIO(b'#!/usr/bin/env python3\n'); out.seek(0, 2)
    files = {'LICENSE': (here.parent/'LICENSE').read_bytes(),
             '__main__.py': b'from cli import entry\nraise SystemExit(entry())\n'}
    for name in ('cli','collector','analytics','frames'):
        files[name+'.py'] = (here/(name+'.py')).read_bytes()
    with ZipFile(out, 'a') as archive:
        for name, content in sorted(files.items()):
            archive.writestr(ZipInfo(name),content)
    return out.getvalue()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(); parser.add_argument('--check', action='store_true')
    check = parser.parse_args().check
    root = Path(__file__).resolve().parents[1]
    data = build(); bundled = root/'npm-package/usage/omds-sidecar.pyz'
    if check:
        if bundled.read_bytes() != data: raise SystemExit('Rebuild plugin collector with python3 sidecar/build.py')
    else:
        for target in (bundled, root/'dist/omds-sidecar.pyz'):
            target.parent.mkdir(exist_ok=True); target.write_bytes(data); print(target)
