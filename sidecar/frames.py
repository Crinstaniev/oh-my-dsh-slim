"""Read complete concatenated Zstandard frames without materializing a transcript on disk."""
try:
    from compression import zstd
except ImportError:  # Python <3.14 / distribution built without Zstandard
    zstd = None

ZSTD_AVAILABLE = zstd is not None
LIMIT = 64 << 20
BLOCK = 64 << 10


class FrameError(ValueError):
    pass


def iter_frames(fp, offset):
    """Yield (next physical offset, validated frame). Torn tails remain uncommitted."""
    if zstd is None:
        raise FrameError('compressed sessions require Python 3.14+ with compression.zstd')
    start = offset
    while True:
        fp.seek(start)
        decoder = zstd.ZstdDecompressor(options={zstd.DecompressionParameter.window_log_max: 26})
        body = bytearray()
        while not decoder.eof:
            buf = fp.read(BLOCK) if decoder.needs_input else b''
            if not buf and decoder.needs_input:
                fp.seek(start)
                return
            try:
                body.extend(decoder.decompress(buf, LIMIT + 1 - len(body)))
            except zstd.ZstdError:
                raise FrameError('invalid Zstandard frame') from None
            consumed = fp.tell() - len(decoder.unused_data) - start
            if len(body) > LIMIT or consumed > LIMIT:
                raise FrameError('session frame exceeds size limit')
        start = fp.tell() - len(decoder.unused_data)
        yield start, bytes(body)
