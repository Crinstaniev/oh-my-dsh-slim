import io
import unittest
from unittest.mock import patch
import frames


@unittest.skipUnless(frames.ZSTD_AVAILABLE,'requires Python with Zstandard')
class Frames(unittest.TestCase):
    def test_concatenation_and_resume(self):
        a = frames.zstd.compress(b'one\n'); b = frames.zstd.compress(b'two\n')
        f = io.BytesIO(a + b[:-1])
        self.assertEqual(list(frames.iter_frames(f,0)),[(len(a), b'one\n')]); self.assertEqual(f.tell(),len(a))
        f.seek(0,2); f.write(b[-1:])
        self.assertEqual(list(frames.iter_frames(f,len(a))),[(len(a+b),b'two\n')])

    def test_invalid_or_excessive_frame_never_emitted(self):
        with self.assertRaises(frames.FrameError):
            list(frames.iter_frames(io.BytesIO(b'not a compressed frame'),0))
        with patch.object(frames,'LIMIT',32), self.assertRaises(frames.FrameError):
            list(frames.iter_frames(io.BytesIO(frames.zstd.compress(b'a'*128)),0))
