"""Build a self-contained zipapp containing only sidecar runtime modules."""
from pathlib import Path
import shutil
import tempfile
import zipapp

if __name__ == '__main__':
    here = Path(__file__).resolve().parent
    out = here.parent/'dist'/'omds-sidecar.pyz'
    out.parent.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory() as temp:
        shutil.copy(here.parent/'LICENSE', temp)
        for name in ('cli','collector','analytics','frames'):
            shutil.copy(here/(name+'.py'),temp)
        (Path(temp)/'__main__.py').write_text('from cli import entry\nraise SystemExit(entry())\n')
        zipapp.create_archive(temp, out, interpreter='/usr/bin/env python3', compressed=True)
    print(out)
