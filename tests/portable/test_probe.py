import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "ops/portable"))
from runtime import PROBE

# Next mengirim CSS dan komponen 404 serial meskipun halaman utama sehat.
FAKE_CURL = r"""
curl() {
  case "$path" in
    healthz) echo ok > "$body"; printf 200; return ;;
    pertandingan) heading="Jadwal pertandingan" ;;
    pilihan) heading="Pilihan pra-laga" ;;
    bukti) heading="Rekam hasil" ;;
  esac
  printf '<html><title>%s | Bola</title><script>".next-error-h1{}"</script>' "$heading" > "$body"
  if [ "$path" = bukti ]; then
    echo "$MARKER" >> "$body"
    printf '%s' "$STATUS"
  else
    printf 200
  fi
}
"""


class ProbeTest(unittest.TestCase):
    def check_response(self, marker="", status="200"):
        with tempfile.TemporaryDirectory() as work:
            result = subprocess.run(
                ["sh", "-ec", FAKE_CURL + PROBE],
                env=dict(os.environ, MARKER=marker, STATUS=status, TMPDIR=work),
                capture_output=True,
            )
            return result.returncode

    def test_serialized_fallback_is_allowed(self):
        self.assertEqual(self.check_response(), 0)

    def test_redirect_and_rendered_errors_block_scheduler(self):
        self.assertNotEqual(self.check_response(status="302"), 0)
        for markup in ('<html id="__next_error__">', '<h1 class="next-error-h1">404</h1>',
                       '<template data-dgst="1234">'):
            with self.subTest(markup=markup):
                self.assertNotEqual(self.check_response(markup), 0)
